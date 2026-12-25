import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Context } from "effect"
import os from "os"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgSession } from "@opencode-ai/core/database/pg-session"
import { PgPermissionRequest } from "@opencode-ai/core/database/pg-permission-request"
import { PgExecutionLease } from "@opencode-ai/core/database/pg-execution-lease"
import { instanceID } from "@opencode-ai/core/runtime-id"
import { PermissionV1Event } from "@opencode-ai/schema/permission-v1"

export const Event = PermissionV1Event

export interface Interface {
  readonly ask: (input: PermissionV1.AskInput) => Effect.Effect<void, PermissionV1.Error>
  readonly reply: (input: PermissionV1.ReplyInput) => Effect.Effect<void, PermissionV1.NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<PermissionV1.Request>>
}

interface PendingEntry {
  info: PermissionV1.Request
  deferred: Deferred.Deferred<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>
}

interface TenantState {
  pending: Map<PermissionV1.ID, PendingEntry>
  approved: PermissionV1.Rule[]
}

interface State {
  tenants: Map<string, TenantState>
}

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(
  Effect.map((tenant) => (tenant._tag === "Some" ? tenant.value : undefined)),
)

function tenantState(state: State, tenant: PgTenant.Tenant | undefined) {
  const key = tenant ? PgTenant.tenantKey(tenant) : ""
  const existing = state.tenants.get(key)
  if (existing) return existing
  const created: TenantState = { pending: new Map(), approved: [] }
  state.tenants.set(key, created)
  return created
}

export function evaluate(permission: string, pattern: string, ...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern)) ?? {
      action: "ask",
      permission,
      pattern: "*",
    }
  )
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const databaseOption = yield* Effect.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        void ctx
        const state: State = { tenants: new Map() }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const tenant of state.tenants.values()) {
              for (const item of tenant.pending.values()) {
                yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
              }
              tenant.pending.clear()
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

    const askPg = (
      db: Database.Interface,
      scope: PgScope.Scope,
      input: PermissionV1.AskInput,
      id: PermissionV1.ID,
      request: Omit<PermissionV1.Request, "id">,
    ) =>
      Effect.gen(function* () {
        const tenant = yield* currentTenant
        const saved = yield* PgPermissionRequest.grants(scope, request.sessionID)
        const rules: PermissionV1.Rule[] = saved.map((row) => ({
          permission: row.permission,
          pattern: row.pattern,
          action: row.action,
        }))
        let needsAsk = false
        for (const pattern of request.patterns) {
          const rule = evaluate(request.permission, pattern, input.ruleset, rules)
          if (rule.action === "deny") {
            return yield* new PermissionV1.DeniedError({
              ruleset: input.ruleset.filter((item) => Wildcard.match(request.permission, item.permission)),
            })
          }
          if (rule.action === "allow") continue
          needsAsk = true
        }
        if (!needsAsk) return
        const info: PermissionV1.Request = { ...request, id }
        const created = yield* PgSession.sessionTimeCreated(scope, request.sessionID)
        const lease = yield* PgExecutionLease.currentLease
        yield* PgScope.transaction(
          db,
          Effect.gen(function* () {
            const txScope = yield* PgScope.accessWith(db)
            yield* PgPermissionRequest.ask(txScope, {
              id,
              sessionID: request.sessionID,
              sessionTimeCreated: created,
              permission: request.permission,
              patterns: [...request.patterns],
              metadata: request.metadata,
              always: [...request.always],
              tool: request.tool,
              ownerID: lease?.owner_id ?? instanceID(),
              ...(lease ? { leaseEpoch: lease.lease_epoch } : {}),
            })
            yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })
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
                new PgExecutionLease.LeaseLostError(`Lease lost for session ${request.sessionID}`),
              )
            }
          }
          const row = yield* PgPermissionRequest.get(scope, id)
          if (!row || row.state === "cancelled" || row.state === "expired") {
            if (tenant) return yield* new PermissionV1.RejectedError()
            return
          }
          if (row.state === "approved") return
          if (row.state === "rejected" || row.state === "corrected") {
            if (row.reply_message) {
              return yield* new PermissionV1.CorrectedError({ feedback: row.reply_message })
            }
            return yield* new PermissionV1.RejectedError()
          }
          delay = Math.min(delay * 2, 2000)
        }
      })

    const ask = Effect.fn("Permission.ask")(function* (input: PermissionV1.AskInput) {
      const tenant = yield* currentTenant
      const { ruleset, ...request } = input
      const id = request.id ?? PermissionV1.ID.ascending()
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) return yield* askPg(database, scope, input, id, request)
      }
      const { approved, pending } = tenantState(yield* InstanceState.get(state), tenant)
      let needsAsk = false

      for (const pattern of request.patterns) {
        const rule = evaluate(request.permission, pattern, ruleset, approved)
        if (rule.action === "deny") {
          return yield* new PermissionV1.DeniedError({
            ruleset: ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
          })
        }
        if (rule.action === "allow") continue
        needsAsk = true
      }

      if (!needsAsk) return

      const info: PermissionV1.Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        metadata: request.metadata,
        always: request.always,
        tool: request.tool,
      }
      yield* Effect.logInfo("asking", { id, permission: info.permission, patterns: info.patterns })

      const deferred = yield* Deferred.make<void, PermissionV1.RejectedError | PermissionV1.CorrectedError>()
      pending.set(id, { info, deferred })
      yield* events.publish(Event.Asked, info)
      return yield* Effect.ensuring(
        Deferred.await(deferred),
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const replyPg = (db: Database.Interface, input: PermissionV1.ReplyInput) =>
      PgScope.transaction(
        db,
        Effect.gen(function* () {
        const scope = yield* PgScope.accessWith(db)
        const stateName = input.reply === "reject" ? "rejected" : "approved"
        const existing = yield* PgPermissionRequest.reply(scope, {
          id: input.requestID,
          state: stateName,
          reply: input.reply,
          message: input.message,
        })
        if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })
        yield* events.publish(Event.Replied, {
          sessionID: existing.session_id as PermissionV1.Request["sessionID"],
          requestID: existing.id as PermissionV1.ID,
          reply: input.reply,
        })

        if (input.reply === "reject") {
          const rows = yield* PgPermissionRequest.rejectSession(
            scope,
            existing.session_id,
            existing.id,
          )
          for (const row of rows) {
            yield* events.publish(Event.Replied, {
              sessionID: row.session_id as PermissionV1.Request["sessionID"],
              requestID: row.id as PermissionV1.ID,
              reply: "reject",
            })
          }
          return
        }
        if (input.reply === "once") return

        const created = yield* PgSession.sessionTimeCreated(scope, existing.session_id)
        for (const pattern of existing.always ?? []) {
          yield* PgPermissionRequest.addGrant(scope, {
            sessionID: existing.session_id,
            sessionTimeCreated: created,
            permission: existing.permission,
            pattern,
            action: "allow",
            sourceRequestID: existing.id,
          })
        }
        const all = yield* PgPermissionRequest.list(scope)
        const rules: PermissionV1.Rule[] = (
          yield* PgPermissionRequest.grants(scope, existing.session_id)
        ).map((row) => ({ permission: row.permission, pattern: row.pattern, action: row.action }))
        for (const candidate of all) {
          if (candidate.session_id !== existing.session_id) continue
          const patterns = Array.isArray(candidate.patterns) ? (candidate.patterns as string[]) : []
          const ok = patterns.every(
            (pattern) => evaluate(candidate.permission, pattern, rules).action === "allow",
          )
          if (!ok) continue
          const approved = yield* PgPermissionRequest.reply(scope, {
            id: candidate.id,
            state: "approved",
            reply: "always",
          })
          if (!approved) continue
          yield* events.publish(Event.Replied, {
            sessionID: approved.session_id as PermissionV1.Request["sessionID"],
            requestID: approved.id as PermissionV1.ID,
            reply: "always",
          })
        }
        }),
      )

    const reply = Effect.fn("Permission.reply")(function* (input: PermissionV1.ReplyInput) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) return yield* replyPg(database, input)
      }
      const { approved, pending } = tenantState(yield* InstanceState.get(state), tenant)
      const existing = pending.get(input.requestID)
      if (!existing) return yield* new PermissionV1.NotFoundError({ requestID: input.requestID })

      pending.delete(input.requestID)
      yield* events.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message
            ? new PermissionV1.CorrectedError({ feedback: input.message })
            : new PermissionV1.RejectedError(),
        )

        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          pending.delete(id)
          yield* events.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new PermissionV1.RejectedError())
        }
        return
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (input.reply === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }

      for (const [id, item] of pending.entries()) {
        if (item.info.sessionID !== existing.info.sessionID) continue
        const ok = item.info.patterns.every(
          (pattern) => evaluate(item.info.permission, pattern, approved).action === "allow",
        )
        if (!ok) continue
        pending.delete(id)
        yield* events.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const rows = yield* PgPermissionRequest.list(scope)
          return rows.map((row) => ({
            id: row.id as PermissionV1.Request["id"],
            sessionID: row.session_id as PermissionV1.Request["sessionID"],
            permission: row.permission,
            patterns: row.patterns,
            metadata: row.metadata as PermissionV1.Request["metadata"],
            always: row.always,
            tool: row.tool as PermissionV1.Request["tool"],
          })) satisfies ReadonlyArray<PermissionV1.Request>
        }
      }
      const pending = tenantState(yield* InstanceState.get(state), tenant).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    return Service.of({ ask, reply, list })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermissionV1.Info) {
  const ruleset: PermissionV1.Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: PermissionV1.Ruleset[]): PermissionV1.Rule[] {
  return rulesets.flat()
}

export function disabled(tools: string[], ruleset: PermissionV1.Ruleset): Set<string> {
  const edits = ["edit", "write", "apply_patch"]
  const reads = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? "edit" : reads.includes(tool) ? "read" : tool
      const rule = ruleset.findLast((rule) => Wildcard.match(permission, rule.permission))
      return rule?.pattern === "*" && rule.action === "deny"
    }),
  )
}

export const defaultLayer = layer.pipe(Layer.provide(EventV2Bridge.defaultLayer))

export const node = LayerNode.make(layer, [EventV2Bridge.node, Database.node])

export * as Permission from "."
