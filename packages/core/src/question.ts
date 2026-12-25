export * as QuestionV2 from "./question"

import { Context, Deferred, Effect, Layer, Schema } from "effect"
import { Question } from "@opencode-ai/schema/question"
import { EventV2 } from "./event"
import { SessionSchema } from "./session/schema"
import { Database } from "./database/database"
import { PgScope } from "./database/pg-scope"
import { PgSession } from "./database/pg-session"
import { PgQuestion } from "./database/pg-question"
import { PgExecutionLease } from "./database/pg-execution-lease"
import { PgTenant } from "./database/pg-tenant"
import { instanceID } from "./runtime-id"

export const ID = Question.ID
export type ID = typeof ID.Type

export const Option = Question.Option
export type Option = typeof Option.Type

export const Info = Question.Info
export type Info = typeof Info.Type

export const Prompt = Question.Prompt
export type Prompt = typeof Prompt.Type

export const Tool = Question.Tool
export type Tool = typeof Tool.Type

export const Request = Question.Request
export type Request = typeof Request.Type

export const Answer = Question.Answer
export type Answer = typeof Answer.Type

export const Reply = Question.Reply
export type Reply = typeof Reply.Type

export const Event = Question.Event

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("QuestionV2.RejectedError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("QuestionV2.NotFoundError", {
  requestID: ID,
}) {}

export interface AskInput {
  readonly sessionID: SessionSchema.ID
  readonly questions: ReadonlyArray<Info>
  readonly tool?: Tool
}

export interface ReplyInput {
  readonly requestID: ID
  readonly answers: ReadonlyArray<Answer>
}

export interface Interface {
  readonly ask: (input: AskInput) => Effect.Effect<ReadonlyArray<Answer>, RejectedError>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError>
  readonly reject: (requestID: ID) => Effect.Effect<void, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Question") {}

interface Pending {
  readonly request: Request
  readonly deferred: Deferred.Deferred<ReadonlyArray<Answer>, RejectedError>
}

/**
 * Location-owned pending prompts. The Location layer map must materialize this
 * layer once per embedded Location so replies cannot settle another Location's
 * deferred request.
 */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const databaseOption = yield* Effect.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined
    const pending = new Map<ID, Pending>()

    const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(
      Effect.map((tenant) => (tenant._tag === "Some" ? tenant.value : undefined)),
    )

    const pgScope = (tenant: PgTenant.Tenant) =>
      Effect.gen(function* () {
        if (!database || database.storage !== "postgres") return undefined
        return yield* PgScope.accessWith(database).pipe(Effect.provideService(PgTenant.TenantContext, tenant))
      })

    const rowRequest = (row: PgQuestion.QuestionRow): Request => ({
      id: row.id as ID,
      sessionID: row.session_id as Request["sessionID"],
      questions: row.questions as ReadonlyArray<Info>,
      ...(row.tool === null || row.tool === undefined ? {} : { tool: row.tool as Tool }),
    })

    yield* Effect.addFinalizer(() =>
      Effect.forEach(pending.values(), (item) => Deferred.fail(item.deferred, new RejectedError()), {
        discard: true,
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pending.clear()
          }),
        ),
      ),
    )

    const askPg = (db: Database.Interface, scope: PgScope.Scope, request: Request) =>
      Effect.gen(function* () {
        const created = yield* PgSession.sessionTimeCreated(scope, request.sessionID)
        const lease = yield* PgExecutionLease.currentLease
        yield* PgScope.transaction(
          db,
          Effect.gen(function* () {
            const txScope = yield* PgScope.accessWith(db)
            yield* PgQuestion.ask(txScope, {
              id: request.id,
              sessionID: request.sessionID,
              sessionTimeCreated: created,
              questions: request.questions,
              tool: request.tool,
              ownerID: lease?.owner_id ?? instanceID(),
              ...(lease ? { leaseEpoch: lease.lease_epoch } : {}),
            })
            yield* events.publish(Event.Asked, request)
          }),
        )
        let delay = 500
        while (true) {
          yield* Effect.sleep(`${delay} millis`)
          if (lease) {
            const ok = yield* PgExecutionLease.guard(scope, lease, 15_000)
            if (!ok) {
              return yield* Effect.die(
                new PgExecutionLease.LeaseLostError(`Lease lost for session ${request.sessionID}`),
              )
            }
          }
          const row = yield* PgQuestion.get(scope, request.id)
          if (!row || row.state === "cancelled" || row.state === "rejected" || row.state === "expired") {
            return yield* new RejectedError()
          }
          if (row.state === "answered") return (row.answers ?? []) as ReadonlyArray<Answer>
          delay = Math.min(delay * 2, 2000)
        }
      })

    const ask = Effect.fn("QuestionV2.ask")((input: AskInput) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const id = ID.ascending()
          const request: Request = { id, ...input }
          const tenant = yield* currentTenant
          if (tenant && database && database.storage === "postgres") {
            const scope = yield* pgScope(tenant)
            if (scope) return yield* restore(askPg(database, scope, request))
          }
          const deferred = yield* Deferred.make<ReadonlyArray<Answer>, RejectedError>()
          pending.set(id, { request, deferred })
          return yield* events.publish(Event.Asked, request).pipe(
            Effect.andThen(restore(Deferred.await(deferred))),
            Effect.ensuring(
              Effect.sync(() => {
                pending.delete(id)
              }),
            ),
          )
        }),
      ),
    )

    const reply = Effect.fn("QuestionV2.reply")((input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const tenant = yield* currentTenant
          if (tenant && database && database.storage === "postgres") {
            const scope = yield* pgScope(tenant)
            if (scope) {
              return yield* PgScope.transaction(
                database,
                Effect.gen(function* () {
                  const txScope = yield* PgScope.accessWith(database)
                  const row = yield* PgQuestion.reply(txScope, input.requestID, input.answers)
                  if (!row) return yield* new NotFoundError({ requestID: input.requestID })
                  yield* events.publish(Event.Replied, {
                    sessionID: row.session_id as Request["sessionID"],
                    requestID: row.id as ID,
                    answers: input.answers.map((answer) => [...answer]),
                  })
                }),
              )
            }
          }
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
          yield* events.publish(Event.Replied, {
            sessionID: existing.request.sessionID,
            requestID: existing.request.id,
            answers: input.answers.map((answer) => [...answer]),
          })
          yield* Deferred.succeed(existing.deferred, input.answers)
          pending.delete(input.requestID)
        }),
      ),
    )

    const reject = Effect.fn("QuestionV2.reject")((requestID: ID) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const tenant = yield* currentTenant
          if (tenant && database && database.storage === "postgres") {
            const scope = yield* pgScope(tenant)
            if (scope) {
              return yield* PgScope.transaction(
                database,
                Effect.gen(function* () {
                  const txScope = yield* PgScope.accessWith(database)
                  const row = yield* PgQuestion.reject(txScope, requestID)
                  if (!row) return yield* new NotFoundError({ requestID })
                  yield* events.publish(Event.Rejected, {
                    sessionID: row.session_id as Request["sessionID"],
                    requestID: row.id as ID,
                  })
                }),
              )
            }
          }
          const existing = pending.get(requestID)
          if (!existing) return yield* new NotFoundError({ requestID })
          yield* events.publish(Event.Rejected, {
            sessionID: existing.request.sessionID,
            requestID: existing.request.id,
          })
          yield* Deferred.fail(existing.deferred, new RejectedError())
          pending.delete(requestID)
        }),
      ),
    )

    const list = Effect.fn("QuestionV2.list")(function* () {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) return (yield* PgQuestion.list(scope)).map(rowRequest)
      }
      return Array.from(pending.values(), (item) => item.request)
    })

    return Service.of({ ask, reply, reject, list })
  }),
)

export const locationLayer = layer
