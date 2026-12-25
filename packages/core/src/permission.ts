export * as PermissionV2 from "./permission"

import { Context, Deferred, Effect as EffectRuntime, Layer, Schema } from "effect"
import { Permission } from "@opencode-ai/schema/permission"
import { EventV2 } from "./event"
import { Location } from "./location"
import { AgentV2 } from "./agent"
import { SessionV2 } from "./session"
import { SessionStore } from "./session/store"
import { Wildcard } from "./util/wildcard"
import { PermissionSaved } from "./permission/saved"
import { Database } from "./database/database"
import { PgScope } from "./database/pg-scope"
import { PgSession } from "./database/pg-session"
import { PgPermissionRequest } from "./database/pg-permission-request"
import { PgExecutionLease } from "./database/pg-execution-lease"
import { PgPermission } from "./database/pg-permission"
import { PgTenant } from "./database/pg-tenant"
import { instanceID } from "./runtime-id"

export { Effect, Rule, Ruleset } from "@opencode-ai/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

const RequestFields = {
  sessionID: Permission.Request.fields.sessionID,
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
}

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export const AssertInput = Schema.Struct({
  id: ID.pipe(Schema.optional),
  ...RequestFields,
  agent: AgentV2.ID.pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.AssertInput" })
export type AssertInput = typeof AssertInput.Type

export const ReplyInput = Schema.Struct({
  requestID: ID,
  reply: Reply,
  message: Schema.String.pipe(Schema.optional),
}).annotate({ identifier: "PermissionV2.ReplyInput" })
export type ReplyInput = typeof ReplyInput.Type

export const AskResult = Schema.Struct({
  id: ID,
  effect: Permission.Effect,
}).annotate({ identifier: "PermissionV2.AskResult" })
export type AskResult = typeof AskResult.Type

export const Event = Permission.Event

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("PermissionV2.RejectedError", {}) {}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionV2.CorrectedError", {
  feedback: Schema.String,
}) {}

export class DeniedError extends Schema.TaggedErrorClass<DeniedError>()("PermissionV2.DeniedError", {
  rules: Permission.Ruleset,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("PermissionV2.NotFoundError", {
  requestID: ID,
}) {}

export type Error = DeniedError | RejectedError | CorrectedError

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource)) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

export interface Interface {
  readonly ask: (input: AssertInput) => EffectRuntime.Effect<AskResult, SessionV2.NotFoundError>
  readonly assert: (input: AssertInput) => EffectRuntime.Effect<void, Error | SessionV2.NotFoundError>
  readonly reply: (input: ReplyInput) => EffectRuntime.Effect<void, NotFoundError>
  readonly get: (id: ID) => EffectRuntime.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionV2.ID) => EffectRuntime.Effect<ReadonlyArray<Request>>
  readonly list: () => EffectRuntime.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Permission") {}

interface Pending {
  readonly request: Request
  readonly agent?: AgentV2.ID
  readonly deferred: Deferred.Deferred<void, RejectedError | CorrectedError>
}

export const layer = Layer.effect(
  Service,
  EffectRuntime.gen(function* () {
    const events = yield* EventV2.Service
    const location = yield* Location.Service
    const agents = yield* AgentV2.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const databaseOption = yield* EffectRuntime.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined
    const pending = new Map<ID, Pending>()

    const currentTenant = EffectRuntime.serviceOption(PgTenant.TenantContext).pipe(
      EffectRuntime.map((tenant) => (tenant._tag === "Some" ? tenant.value : undefined)),
    )

    const pgScope = (tenant: PgTenant.Tenant) =>
      EffectRuntime.gen(function* () {
        if (!database || database.storage !== "postgres") return undefined
        return yield* PgScope.accessWith(database).pipe(
          EffectRuntime.provideService(PgTenant.TenantContext, tenant),
        )
      })

    const rowRequest = (row: PgPermissionRequest.RequestRow): Request => ({
      id: row.id as ID,
      sessionID: row.session_id as Request["sessionID"],
      action: row.permission,
      resources: row.patterns,
      ...(row.always.length ? { save: row.always } : {}),
      ...(row.metadata === null || row.metadata === undefined
        ? {}
        : { metadata: row.metadata as Record<string, unknown> }),
      ...(row.tool === null || row.tool === undefined ? {} : { source: row.tool as Request["source"] }),
    })

    yield* EffectRuntime.addFinalizer(() =>
      EffectRuntime.forEach(pending.values(), (item) => Deferred.fail(item.deferred, new RejectedError()), {
        discard: true,
      }).pipe(
        EffectRuntime.ensuring(
          EffectRuntime.sync(() => {
            pending.clear()
          }),
        ),
      ),
    )

    const savedRules = EffectRuntime.fnUntraced(function* () {
      return (yield* saved.list({ projectID: location.project.id })).map(
        (item): Permission.Rule => ({ action: item.action, resource: item.resource, effect: "allow" }),
      )
    })

    const configured = EffectRuntime.fn("PermissionV2.configured")(function* (
      sessionID: SessionV2.ID,
      agentID?: AgentV2.ID,
    ) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionV2.NotFoundError({ sessionID })
      const agent = yield* agents.resolve(agentID ?? session.agent)
      return agent?.permissions ?? missingAgentPermissions
    })

    function denied(input: AssertInput, rules: Permission.Ruleset) {
      return input.resources.some((resource) => evaluate(input.action, resource, rules).effect === "deny")
    }

    function relevant(input: AssertInput, rules: Permission.Ruleset) {
      return rules.filter((rule) => Wildcard.match(input.action, rule.action))
    }

    const evaluateInput = EffectRuntime.fnUntraced(function* (input: AssertInput) {
      const rules = yield* configured(input.sessionID, input.agent)
      if (denied(input, rules)) return { effect: "deny" as const, rules }
      const all = [...rules, ...(yield* savedRules())]
      const effects = input.resources.map((resource) => evaluate(input.action, resource, all).effect)
      const effect: Permission.Effect = effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow"
      return { effect, rules: all }
    })

    function request(input: AssertInput): Request {
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: input.save,
        metadata: input.metadata,
        source: input.source,
      }
    }

    const create = (request: Request, agent?: AgentV2.ID) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const deferred = yield* Deferred.make<void, RejectedError | CorrectedError>()
          const item = { request, agent, deferred }
          if (pending.has(request.id)) return yield* EffectRuntime.die(`Duplicate pending permission ID: ${request.id}`)
          pending.set(request.id, item)
          yield* events
            .publish(Event.Asked, request)
            .pipe(EffectRuntime.onError(() => EffectRuntime.sync(() => pending.delete(request.id))))
          return item
        }),
      )

    const createPg = (db: Database.Interface, scope: PgScope.Scope, value: Request) =>
      EffectRuntime.gen(function* () {
        const created = yield* PgSession.sessionTimeCreated(scope, value.sessionID)
        const lease = yield* PgExecutionLease.currentLease
        yield* PgScope.transaction(
          db,
          EffectRuntime.gen(function* () {
            const txScope = yield* PgScope.accessWith(db)
            yield* PgPermissionRequest.ask(txScope, {
              id: value.id,
              sessionID: value.sessionID,
              sessionTimeCreated: created,
              permission: value.action,
              patterns: [...value.resources],
              metadata: value.metadata,
              always: [...(value.save ?? [])],
              tool: value.source,
              ownerID: lease?.owner_id ?? instanceID(),
              ...(lease ? { leaseEpoch: lease.lease_epoch } : {}),
            })
            yield* events.publish(Event.Asked, value)
          }),
        )
      })

    const waitPg = (db: Database.Interface, scope: PgScope.Scope, sessionID: string, id: ID) =>
      EffectRuntime.gen(function* () {
        const lease = yield* PgExecutionLease.currentLease
        let delay = 500
        while (true) {
          yield* EffectRuntime.sleep(`${delay} millis`)
          if (lease) {
            const ok = yield* PgExecutionLease.guard(scope, lease, 15_000)
            if (!ok) {
              return yield* EffectRuntime.die(
                new PgExecutionLease.LeaseLostError(`Lease lost for session ${sessionID}`),
              )
            }
          }
          const row = yield* PgPermissionRequest.get(scope, id)
          if (!row || row.state === "cancelled" || row.state === "expired") {
            return yield* new RejectedError()
          }
          if (row.state === "approved") return
          if (row.state === "rejected" || row.state === "corrected") {
            if (row.reply_message) return yield* new CorrectedError({ feedback: row.reply_message })
            return yield* new RejectedError()
          }
          delay = Math.min(delay * 2, 2000)
        }
      })

    const ask = EffectRuntime.fn("PermissionV2.ask")(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      const value = request(input)
      if (result.effect !== "ask") return { id: value.id, effect: result.effect }
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          yield* createPg(database, scope, value)
          return { id: value.id, effect: result.effect }
        }
      }
      yield* create(value, input.agent)
      return { id: value.id, effect: result.effect }
    })

    const assert = EffectRuntime.fn("PermissionV2.assert")((input: AssertInput) =>
      EffectRuntime.uninterruptibleMask((restore) =>
        EffectRuntime.gen(function* () {
          const result = yield* evaluateInput(input)
          if (result.effect === "deny") {
            return yield* new DeniedError({
              rules: relevant(input, result.rules),
            })
          }
          if (result.effect === "allow") return
          const value = request(input)
          const tenant = yield* currentTenant
          if (tenant && database && database.storage === "postgres") {
            const scope = yield* pgScope(tenant)
            if (scope) {
              yield* createPg(database, scope, value)
              return yield* restore(waitPg(database, scope, value.sessionID, value.id))
            }
          }
          const item = yield* create(value, input.agent)
          return yield* restore(Deferred.await(item.deferred)).pipe(
            EffectRuntime.ensuring(
              EffectRuntime.sync(() => {
                pending.delete(item.request.id)
              }),
            ),
          )
        }),
      ),
    )

    const replyPg = (db: Database.Interface, scope: PgScope.Scope, input: ReplyInput) =>
      EffectRuntime.gen(function* () {
        const existing = yield* PgPermissionRequest.get(scope, input.requestID)
        if (!existing || existing.state !== "pending") return yield* new NotFoundError({ requestID: input.requestID })
        const value = rowRequest(existing)
        if (input.reply === "reject") {
          yield* PgScope.transaction(
            db,
            EffectRuntime.gen(function* () {
              const txScope = yield* PgScope.accessWith(db)
              const row = yield* PgPermissionRequest.reply(txScope, {
                id: input.requestID,
                state: "rejected",
                reply: "reject",
                message: input.message,
              })
              if (!row) return yield* new NotFoundError({ requestID: input.requestID })
              yield* events.publish(Event.Replied, {
                sessionID: value.sessionID,
                requestID: value.id,
                reply: "reject",
              })
              const others = yield* PgPermissionRequest.rejectSession(txScope, value.sessionID, value.id)
              for (const other of others) {
                yield* events.publish(Event.Replied, {
                  sessionID: other.session_id as Request["sessionID"],
                  requestID: other.id as ID,
                  reply: "reject",
                })
              }
            }),
          )
          return
        }
        yield* PgScope.transaction(
          db,
          EffectRuntime.gen(function* () {
            const txScope = yield* PgScope.accessWith(db)
            const row = yield* PgPermissionRequest.reply(txScope, {
              id: input.requestID,
              state: "approved",
              reply: input.reply,
            })
            if (!row) return yield* new NotFoundError({ requestID: input.requestID })
            if (input.reply === "always" && value.save?.length) {
              yield* PgPermission.add(txScope, {
                projectID: location.project.id,
                action: value.action,
                resources: value.save,
                id: () => PermissionSaved.ID.create(),
              })
            }
            yield* events.publish(Event.Replied, {
              sessionID: value.sessionID,
              requestID: value.id,
              reply: input.reply,
            })
          }),
        )
        if (input.reply !== "always" || !value.save?.length) return
        const rememberedRules = yield* savedRules()
        const candidates = yield* PgPermissionRequest.list(scope)
        for (const candidate of candidates) {
          if (candidate.id === value.id) continue
          const item = rowRequest(candidate)
          const rules = yield* configured(item.sessionID).pipe(
            EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
          )
          if (!rules) continue
          if (denied(item, rules)) continue
          const effective = [...rules, ...rememberedRules]
          if (!item.resources.every((resource) => evaluate(item.action, resource, effective).effect === "allow")) {
            continue
          }
          yield* PgScope.transaction(
            db,
            EffectRuntime.gen(function* () {
              const txScope = yield* PgScope.accessWith(db)
              const approved = yield* PgPermissionRequest.reply(txScope, {
                id: item.id,
                state: "approved",
                reply: "always",
              })
              if (!approved) return
              yield* events.publish(Event.Replied, {
                sessionID: item.sessionID,
                requestID: item.id,
                reply: "always",
              })
            }),
          )
        }
      })

    const reply = EffectRuntime.fn("PermissionV2.reply")((input: ReplyInput) =>
      EffectRuntime.uninterruptible(
        EffectRuntime.gen(function* () {
          const tenant = yield* currentTenant
          if (tenant && database && database.storage === "postgres") {
            const scope = yield* pgScope(tenant)
            if (scope) return yield* replyPg(database, scope, input)
          }
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
          yield* events.publish(Event.Replied, {
            sessionID: existing.request.sessionID,
            requestID: existing.request.id,
            reply: input.reply,
          })

          if (input.reply === "reject") {
            yield* Deferred.fail(
              existing.deferred,
              input.message ? new CorrectedError({ feedback: input.message }) : new RejectedError(),
            )
            pending.delete(input.requestID)
            for (const [id, item] of pending) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              yield* events.publish(Event.Replied, {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "reject",
              })
              yield* Deferred.fail(item.deferred, new RejectedError())
              pending.delete(id)
            }
            return
          }

          if (input.reply === "always" && existing.request.save?.length) {
            yield* saved.add({
              projectID: location.project.id,
              action: existing.request.action,
              resources: existing.request.save,
            })
          }
          yield* Deferred.succeed(existing.deferred, undefined)
          pending.delete(input.requestID)
          if (input.reply !== "always" || !existing.request.save?.length) return

          const rememberedRules = yield* savedRules()
          for (const [id, item] of pending) {
            const input = { ...item.request }
            const rules = yield* configured(item.request.sessionID, item.agent).pipe(
              EffectRuntime.catchTag("Session.NotFoundError", () => EffectRuntime.succeed(undefined)),
            )
            if (!rules) continue
            if (denied(input, rules)) continue
            const effective = [...rules, ...rememberedRules]
            if (
              !item.request.resources.every(
                (resource) => evaluate(item.request.action, resource, effective).effect === "allow",
              )
            )
              continue
            yield* events.publish(Event.Replied, {
              sessionID: item.request.sessionID,
              requestID: item.request.id,
              reply: "always",
            })
            yield* Deferred.succeed(item.deferred, undefined)
            pending.delete(id)
          }
        }),
      ),
    )

    const list = EffectRuntime.fn("PermissionV2.list")(function* () {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) return (yield* PgPermissionRequest.list(scope)).map(rowRequest)
      }
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = EffectRuntime.fn("PermissionV2.get")(function* (id: ID) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const row = yield* PgPermissionRequest.get(scope, id)
          return row?.state === "pending" ? rowRequest(row) : undefined
        }
      }
      return pending.get(id)?.request
    })

    const forSession = EffectRuntime.fn("PermissionV2.forSession")(function* (sessionID: SessionV2.ID) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          return (yield* PgPermissionRequest.list(scope))
            .map(rowRequest)
            .filter((request) => request.sessionID === sessionID)
        }
      }
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    return Service.of({ ask, assert, reply, get, forSession, list })
  }),
)

export const locationLayer = layer.pipe(Layer.provideMerge(AgentV2.locationLayer))
