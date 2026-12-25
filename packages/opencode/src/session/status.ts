import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "./schema"
import { Effect, Layer, Context } from "effect"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionStatusEvent } from "@opencode-ai/schema/session-status-event"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgExecutionLease } from "@opencode-ai/core/database/pg-execution-lease"
import { instanceID } from "@opencode-ai/core/runtime-id"

export const Info = SessionStatusEvent.Info
export type Info = SessionStatusEvent.Info

export const Event = SessionStatusEvent

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Map<SessionID, Info>>
  readonly set: (sessionID: SessionID, status: Info) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStatus") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const databaseOption = yield* Effect.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined

    const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(
      Effect.map((tenant) => tenant._tag === "Some" ? tenant.value : undefined),
    )
    const keyOf = (sessionID: SessionID, tenant: PgTenant.Tenant | undefined) =>
      `${tenant ? PgTenant.tenantKey(tenant) : ""}\u0000${sessionID}`

    const state = yield* InstanceState.make(
      Effect.fn("SessionStatus.state")(() => Effect.succeed(new Map<string, Info>())),
    )

    // Server-wide view of every non-idle session, across all instances. The
    // per-directory `state` map only answers "what is busy in THIS directory";
    // this side table backs `list()` so /session/status reports every session
    // currently generating, no matter which directory it runs under. Entries
    // are keyed by tenant + session so a shared PostgreSQL deployment never
    // exposes another tenant's sessions or lets colliding IDs overwrite state.
    const active = new Map<string, { readonly info: Info; readonly tenant?: PgTenant.Tenant }>()

    const pgScope = (tenant: PgTenant.Tenant) =>
      Effect.gen(function* () {
        if (!database || database.storage !== "postgres") return undefined
        return yield* PgScope.accessWith(database).pipe(
          Effect.provideService(PgTenant.TenantContext, tenant),
        )
      })

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const row = yield* PgExecutionLease.getActive(scope, sessionID)
          if (!row) return { type: "idle" as const }
          return (row.status_payload ?? { type: "busy" }) as Info
        }
      }
      const data = yield* InstanceState.get(state)
      return data.get(keyOf(sessionID, tenant)) ?? { type: "idle" as const }
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const rows = yield* PgExecutionLease.listActive(scope)
          return new Map(
            rows.map((row) => [
              row.session_id as SessionID,
              (row.status_payload ?? { type: "busy" }) as Info,
            ]),
          )
        }
      }
      return new Map(
        [...active.entries()]
          .filter(([, entry]) =>
            PgTenant.matches(tenant, entry.tenant),
          )
          .map(([key, entry]) => [key.slice(key.lastIndexOf("\u0000") + 1) as SessionID, entry.info] as const),
      )
    })

    const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres" && status.type !== "idle") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const lease = yield* PgExecutionLease.currentLease
          yield* PgExecutionLease.setStatusByOwner(scope, {
            sessionID,
            ownerID: lease?.owner_id ?? instanceID(),
            payload: status,
            ttlMs: 15_000,
          })
        }
      }
      const data = yield* InstanceState.get(state)
      const key = keyOf(sessionID, tenant)
      yield* events.publish(Event.Status, { sessionID, status })
      if (status.type === "idle") {
        yield* events.publish(Event.Idle, { sessionID })
        data.delete(key)
        yield* Effect.sync(() => active.delete(key))
        return
      }
      data.set(key, status)
      yield* Effect.sync(() => active.set(key, { info: status, ...(tenant ? { tenant } : {}) }))
    })

    return Service.of({ get, list, set })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(EventV2Bridge.defaultLayer))

export const node = LayerNode.make(layer, [EventV2Bridge.node, Database.node])

export * as SessionStatus from "./status"
