import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Deferred, Effect, Layer, Schema, Context } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "@/session/schema"
import { QuestionID } from "./schema"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgSession } from "@opencode-ai/core/database/pg-session"
import { PgQuestion } from "@opencode-ai/core/database/pg-question"
import { PgExecutionLease } from "@opencode-ai/core/database/pg-execution-lease"
import { instanceID } from "@opencode-ai/core/runtime-id"
import { QuestionV1 } from "@opencode-ai/schema/question-v1"

export const Option = QuestionV1.Option
export type Option = typeof Option.Type
export const Info = QuestionV1.Info
export type Info = typeof Info.Type
export const Prompt = QuestionV1.Prompt
export type Prompt = typeof Prompt.Type
export const Tool = QuestionV1.Tool
export type Tool = typeof Tool.Type
export const Request = QuestionV1.Request
export type Request = typeof Request.Type
export const Answer = QuestionV1.Answer
export type Answer = typeof Answer.Type
export const Reply = QuestionV1.Reply
export type Reply = typeof Reply.Type
export const Replied = QuestionV1.Replied
export const Rejected = QuestionV1.Rejected
export const Event = QuestionV1.Event

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("QuestionRejectedError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Question.NotFoundError", {
  requestID: QuestionID,
}) {}

interface PendingEntry {
  info: Request
  deferred: Deferred.Deferred<ReadonlyArray<Answer>, RejectedError>
}

interface State {
  tenants: Map<string, Map<QuestionID, PendingEntry>>
}

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(
  Effect.map((tenant) => (tenant._tag === "Some" ? tenant.value : undefined)),
)

function pendingFor(state: State, tenant: PgTenant.Tenant | undefined) {
  const key = tenant ? PgTenant.tenantKey(tenant) : ""
  const existing = state.tenants.get(key)
  if (existing) return existing
  const created = new Map<QuestionID, PendingEntry>()
  state.tenants.set(key, created)
  return created
}

// Service

export interface Interface {
  readonly ask: (input: {
    sessionID: SessionID
    questions: ReadonlyArray<Info>
    tool?: Tool
  }) => Effect.Effect<ReadonlyArray<Answer>, RejectedError>
  readonly reply: (input: {
    requestID: QuestionID
    answers: ReadonlyArray<Answer>
  }) => Effect.Effect<void, NotFoundError>
  readonly reject: (requestID: QuestionID) => Effect.Effect<void, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Question") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const databaseOption = yield* Effect.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined
    const state = yield* InstanceState.make<State>(
      Effect.fn("Question.state")(function* () {
        const state: State = { tenants: new Map() }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const pending of state.tenants.values()) {
              for (const item of pending.values()) {
                yield* Deferred.fail(item.deferred, new RejectedError())
              }
              pending.clear()
            }
            state.tenants.clear()
          }),
        )

        return state
      }),
    )

    const pgScope = (tenant: PgTenant.Tenant) =>
      Effect.gen(function* () {
        if (!database || database.storage !== "postgres") return undefined
        return yield* PgScope.accessWith(database).pipe(
          Effect.provideService(PgTenant.TenantContext, tenant),
        )
      })

    const ask = Effect.fn("Question.ask")(function* (input: {
      sessionID: SessionID
      questions: ReadonlyArray<Info>
      tool?: Tool
    }) {
      const tenant = yield* currentTenant
      const id = QuestionID.ascending()
      yield* Effect.logInfo("asking", { id, questions: input.questions.length })
      const info: Request = {
        id,
        sessionID: input.sessionID,
        questions: input.questions,
        tool: input.tool,
      }
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const created = yield* PgSession.sessionTimeCreated(scope, input.sessionID)
          const lease = yield* PgExecutionLease.currentLease
          yield* PgScope.transaction(
            database,
            Effect.gen(function* () {
              const txScope = yield* PgScope.accessWith(database)
              yield* PgQuestion.ask(txScope, {
                id,
                sessionID: input.sessionID,
                sessionTimeCreated: created,
                questions: input.questions,
                tool: input.tool,
                ownerID: lease?.owner_id ?? instanceID(),
                ...(lease ? { leaseEpoch: lease.lease_epoch } : {}),
              })
              yield* events.publish(Event.Asked, info)
            }),
          )
          let delay = 500
          while (true) {
            yield* Effect.sleep(`${delay} millis`)
            if (lease) {
              const ok = yield* PgExecutionLease.guard(scope, lease, 15_000)
              if (!ok) {
                return yield* Effect.die(
                  new PgExecutionLease.LeaseLostError(`Lease lost for session ${input.sessionID}`),
                )
              }
            }
            const row = yield* PgQuestion.get(scope, id)
            if (!row || row.state === "cancelled" || row.state === "rejected") {
              return yield* new RejectedError()
            }
            if (row.state === "answered") {
              return (row.answers ?? []) as ReadonlyArray<Answer>
            }
            delay = Math.min(delay * 2, 2000)
          }
        }
      }
      const pending = pendingFor(yield* InstanceState.get(state), tenant)
      const deferred = yield* Deferred.make<ReadonlyArray<Answer>, RejectedError>()
      pending.set(id, { info, deferred })
      yield* events.publish(Event.Asked, info)
      return yield* Effect.ensuring(
        Deferred.await(deferred),
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const reply = Effect.fn("Question.reply")(function* (input: {
      requestID: QuestionID
      answers: ReadonlyArray<Answer>
    }) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          return yield* PgScope.transaction(
            database,
            Effect.gen(function* () {
              const txScope = yield* PgScope.accessWith(database)
              const row = yield* PgQuestion.reply(txScope, input.requestID, input.answers)
              if (!row) {
                yield* Effect.logWarning("reply for unknown request", { requestID: input.requestID })
                return yield* new NotFoundError({ requestID: input.requestID })
              }
              yield* Effect.logInfo("replied", { requestID: input.requestID, answers: input.answers })
              yield* events.publish(Event.Replied, {
                sessionID: row.session_id as SessionID,
                requestID: row.id as QuestionID,
                answers: input.answers.map((a) => [...a]),
              })
            }),
          )
        }
      }
      const pending = pendingFor(yield* InstanceState.get(state), tenant)
      const existing = pending.get(input.requestID)
      if (!existing) {
        yield* Effect.logWarning("reply for unknown request", { requestID: input.requestID })
        return yield* new NotFoundError({ requestID: input.requestID })
      }
      pending.delete(input.requestID)
      yield* Effect.logInfo("replied", { requestID: input.requestID, answers: input.answers })
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        answers: input.answers.map((a) => [...a]),
      })
      yield* Deferred.succeed(existing.deferred, input.answers)
    })

    const reject = Effect.fn("Question.reject")(function* (requestID: QuestionID) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          return yield* PgScope.transaction(
            database,
            Effect.gen(function* () {
              const txScope = yield* PgScope.accessWith(database)
              const row = yield* PgQuestion.reject(txScope, requestID)
              if (!row) {
                yield* Effect.logWarning("reject for unknown request", { requestID })
                return yield* new NotFoundError({ requestID })
              }
              yield* Effect.logInfo("rejected", { requestID })
              yield* events.publish(Event.Rejected, {
                sessionID: row.session_id as SessionID,
                requestID: row.id as QuestionID,
              })
            }),
          )
        }
      }
      const pending = pendingFor(yield* InstanceState.get(state), tenant)
      const existing = pending.get(requestID)
      if (!existing) {
        yield* Effect.logWarning("reject for unknown request", { requestID })
        return yield* new NotFoundError({ requestID })
      }
      pending.delete(requestID)
      yield* Effect.logInfo("rejected", { requestID })
      yield* events.publish(Event.Rejected, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
      })
      yield* Deferred.fail(existing.deferred, new RejectedError())
    })

    const list = Effect.fn("Question.list")(function* () {
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const rows = yield* PgQuestion.list(scope)
          return rows.map((row) => ({
            id: row.id as QuestionID,
            sessionID: row.session_id as SessionID,
            questions: row.questions as ReadonlyArray<Info>,
            ...(row.tool === null || row.tool === undefined ? {} : { tool: row.tool as Tool }),
          })) satisfies ReadonlyArray<Request>
        }
      }
      const pending = pendingFor(yield* InstanceState.get(state), tenant)
      return Array.from(pending.values(), (x) => x.info)
    })

    return Service.of({ ask, reply, reject, list })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(EventV2Bridge.defaultLayer))

export const node = LayerNode.make(layer, [EventV2Bridge.node, Database.node])

export * as Question from "."
