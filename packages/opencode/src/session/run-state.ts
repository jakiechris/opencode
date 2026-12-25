import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgExecutionLease } from "@opencode-ai/core/database/pg-execution-lease"
import { PgPermissionRequest } from "@opencode-ai/core/database/pg-permission-request"
import { PgQuestion } from "@opencode-ai/core/database/pg-question"
import { PgSession } from "@opencode-ai/core/database/pg-session"
import { InstanceState } from "@/effect/instance-state"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Runner } from "@/effect/runner"
import { BackgroundJob } from "@/background/job"
import { Effect, Latch, Layer, Option, Scope, Context } from "effect"
import { Session } from "./session"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"
import { instanceID } from "@opencode-ai/core/runtime-id"

export interface Interface {
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
  ) => Effect.Effect<SessionV1.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    ready?: Latch.Latch,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const status = yield* SessionStatus.Service
    const databaseOption = yield* Effect.serviceOption(Database.Service)
    const database = databaseOption._tag === "Some" ? databaseOption.value : undefined
    const pgScope = (tenant: PgTenant.Tenant) =>
      Effect.gen(function* () {
        if (!database || database.storage !== "postgres") return undefined
        return yield* PgScope.accessWith(database).pipe(
          Effect.provideService(PgTenant.TenantContext, tenant),
        )
      })

    const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(Effect.map(Option.getOrUndefined))

    const TTL_MS = 15_000
    const HEARTBEAT_MS = 1_000

    const claimWithWait = (
      scope: PgScope.Scope,
      sessionID: SessionID,
      sessionTimeCreated: number,
    ): Effect.Effect<PgExecutionLease.Lease> =>
      PgExecutionLease.claim(scope, {
        sessionID,
        sessionTimeCreated,
        ownerID: instanceID(),
        ttlMs: TTL_MS,
        statusPayload: { type: "busy" },
      }).pipe(
        Effect.flatMap((claimed) =>
          claimed
            ? Effect.succeed(claimed)
            : Effect.sleep("500 millis").pipe(Effect.flatMap(() => claimWithWait(scope, sessionID, sessionTimeCreated))),
        ),
      )

    const watchLease = (
      scope: PgScope.Scope,
      lease: PgExecutionLease.Lease,
      onCancel: Effect.Effect<void>,
      sessionID: SessionID,
    ): Effect.Effect<never> =>
      Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(`${HEARTBEAT_MS} millis`)
          const alive = yield* PgExecutionLease.renew(scope, lease, TTL_MS)
          if (!alive) {
            yield* onCancel
            return yield* Effect.die(new PgExecutionLease.LeaseLostError(`Lease lost for session ${sessionID}`))
          }
          if (yield* PgExecutionLease.checkCancel(scope, lease)) {
            yield* onCancel
            return yield* Effect.never
          }
        }
      })
    const keyOf = (sessionID: SessionID, tenant: PgTenant.Tenant | undefined) =>
      `${tenant ? PgTenant.tenantKey(tenant) : ""}\u0000${sessionID}`

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners = new Map<string, Runner.Runner<SessionV1.WithParts>>()
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(runners.values(), (runner) => runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            })
            runners.clear()
          }),
        )
        return { runners, scope }
      }),
    )

    const runner = Effect.fn("SessionRunState.runner")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ) {
      const tenant = yield* currentTenant
      const key = keyOf(sessionID, tenant)
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(key)
      if (existing) return existing
      const next = Runner.make<SessionV1.WithParts>(data.scope, {
        onIdle: Effect.gen(function* () {
          data.runners.delete(key)
          yield* tenant ? Effect.provideService(status.set(sessionID, { type: "idle" }), PgTenant.TenantContext, tenant) : status.set(sessionID, { type: "idle" })
        }),
        onBusy: tenant ? Effect.provideService(status.set(sessionID, { type: "busy" }), PgTenant.TenantContext, tenant) : status.set(sessionID, { type: "busy" }),
        onInterrupt,
      })
      data.runners.set(key, next)
      return next
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const active = yield* PgExecutionLease.getActive(scope, sessionID)
          if (active) yield* busyError(sessionID)
        }
      }
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(keyOf(sessionID, tenant))
      if (existing?.busy) yield* busyError(sessionID)
    })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      yield* cancelBackgroundJobs(background, sessionID)
      const tenant = yield* currentTenant
      if (tenant && database?.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          yield* PgExecutionLease.requestCancel(scope, sessionID)
          yield* PgPermissionRequest.cancelPending(scope, sessionID)
          yield* PgQuestion.cancelPending(scope, sessionID)
        }
      }
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(keyOf(sessionID, tenant))
      if (!existing) {
        if (database?.storage !== "postgres") yield* status.set(sessionID, { type: "idle" })
        return
      }
      yield* existing.cancel
    })

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
    ) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const created = yield* PgSession.sessionTimeCreated(scope, sessionID)
          const lease = yield* claimWithWait(scope, sessionID, created)
          const current = yield* runner(sessionID, onInterrupt)
          const run = current
            .ensureRunning(work)
            .pipe(Effect.provideService(PgExecutionLease.ActiveLeaseContext, lease))
          const monitor = watchLease(scope, lease, current.cancel, sessionID)
          return yield* Effect.race(run, monitor).pipe(
            Effect.ensuring(PgExecutionLease.release(scope, lease, TTL_MS, true).pipe(Effect.ignore)),
          )
        }
      }
      return yield* (yield* runner(sessionID, onInterrupt)).ensureRunning(work)
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      ready?: Latch.Latch,
    ) {
      const tenant = yield* currentTenant
      if (tenant && database && database.storage === "postgres") {
        const scope = yield* pgScope(tenant)
        if (scope) {
          const created = yield* PgSession.sessionTimeCreated(scope, sessionID)
          const claimed = yield* PgExecutionLease.claim(scope, {
            sessionID,
            sessionTimeCreated: created,
            ownerID: instanceID(),
            ttlMs: TTL_MS,
            statusPayload: { type: "busy" },
          })
          if (!claimed) return yield* busyError(sessionID)
          const lease = claimed
          const current = yield* runner(sessionID, onInterrupt)
          const run = current
            .startShell(work, ready)
            .pipe(
              Effect.provideService(PgExecutionLease.ActiveLeaseContext, lease),
              Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))),
            )
          const monitor = watchLease(scope, lease, current.cancel, sessionID)
          return yield* Effect.race(run, monitor).pipe(
            Effect.ensuring(PgExecutionLease.release(scope, lease, TTL_MS, true).pipe(Effect.ignore)),
          )
        }
      }
      return yield* (yield* runner(sessionID, onInterrupt))
        .startShell(work, ready)
        .pipe(Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))))
    })

    return Service.of({ assertNotBusy, cancel, ensureRunning, startShell })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(BackgroundJob.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
)

const cancelBackgroundJobs = Effect.fn("SessionRunState.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  const pending = new Set<string>([sessionID])
  const cancelled = new Set<string>()
  const matches = (job: BackgroundJob.Info) => {
    if (job.status !== "running") return false
    if (cancelled.has(job.id)) return false
    if (pending.has(job.id)) return true
    if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
    return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
  }
  let batch = jobs.filter(matches)
  while (batch.length > 0) {
    yield* Effect.forEach(
      batch,
      (job) =>
        background.cancel(job.id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cancelled.add(job.id)
              pending.add(job.id)
              if (typeof job.metadata?.sessionId === "string") pending.add(job.metadata.sessionId)
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    )
    batch = jobs.filter(matches)
  }
})

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export const node = LayerNode.make(layer, [BackgroundJob.node, SessionStatus.node, Database.node])

export * as SessionRunState from "./run-state"
