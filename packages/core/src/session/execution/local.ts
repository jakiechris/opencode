import { Cause, Effect, Layer, Option } from "effect"
import { Database } from "../../database/database"
import { PgExecutionLease } from "../../database/pg-execution-lease"
import { PgPermissionRequest } from "../../database/pg-permission-request"
import { PgQuestion } from "../../database/pg-question"
import { PgToolRun } from "../../database/pg-tool-run"
import { PgScope } from "../../database/pg-scope"
import { PgSession } from "../../database/pg-session"
import { PgTenant } from "../../database/pg-tenant"
import { LocationServiceMap, locationKey } from "../../location-layer"
import { instanceID } from "../../runtime-id"
import { SessionRunCoordinator } from "../run-coordinator"
import { SessionRunner } from "../runner"
import { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { SessionExecution } from "../execution"

/** Current-process routing for implicit-local Locations. Future remote placement belongs here. */
const keyOf = (sessionID: SessionSchema.ID, tenant: PgTenant.Tenant | undefined) =>
  JSON.stringify(tenant ? [tenant.app_id, tenant.user_id, sessionID] : ["", "", sessionID])

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(Effect.map(Option.getOrUndefined))

const isLeaseLostCause = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Cause.isDieReason(reason) && reason.defect instanceof PgExecutionLease.LeaseLostError,
  )

const TTL_MS = 15_000
const HEARTBEAT_MS = 5_000

export const layer = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap
    const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
    const usePg = database?.storage === "postgres"

    const asTenant = <A, E, R>(
      tenant: PgTenant.Tenant | undefined,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      tenant ? Effect.provideService(effect, PgTenant.TenantContext, tenant) : effect

    const drainPg = <E>(
      sessionID: SessionSchema.ID,
      tenant: PgTenant.Tenant,
      force: boolean,
    ): Effect.Effect<void, E | SessionRunner.RunError> =>
      asTenant(
        tenant,
        Effect.gen(function* () {
          if (!database || database.storage !== "postgres") return
          const scope = yield* PgScope.accessWith(database)
          const session = yield* store.get(sessionID)
          if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
          const created = yield* PgSession.sessionTimeCreated(scope, sessionID)
          const claimed = yield* PgExecutionLease.claim(scope, {
            sessionID,
            sessionTimeCreated: created,
            ownerID: instanceID(),
            ttlMs: TTL_MS,
            statusPayload: { type: "busy" },
          })
          if (!claimed) return
          const lease = claimed
          yield* PgPermissionRequest.cancelPending(scope, sessionID)
          yield* PgQuestion.cancelPending(scope, sessionID)
          yield* PgToolRun.markInterrupted(scope, sessionID)
          let nextForce = force
          while (true) {
            const run = SessionRunner.Service.use((runner) => runner.run({ sessionID, force: nextForce })).pipe(
              Effect.provide(locations.get(locationKey(session.location, tenant))),
              Effect.provideService(PgExecutionLease.ActiveLeaseContext, lease),
              Effect.as("done" as const),
              Effect.catchCause((cause) => {
                if (isLeaseLostCause(cause)) return Effect.succeed("lost" as const)
                if (Cause.hasInterruptsOnly(cause)) return Effect.succeed("done" as const)
                return Effect.logError("Failed to drain Session", cause).pipe(
                  Effect.annotateLogs({ sessionID }),
                  Effect.as("done" as const),
                )
              }),
            )
            const monitor = Effect.gen(function* () {
              while (true) {
                yield* Effect.sleep(`${HEARTBEAT_MS} millis`)
                const alive = yield* PgExecutionLease.renew(scope, lease, TTL_MS)
                if (!alive) return yield* Effect.fail(new PgExecutionLease.LeaseLostError("lease lost"))
                if (yield* PgExecutionLease.checkCancel(scope, lease)) return "cancelled" as const
              }
            }).pipe(
              Effect.catch((error) =>
                error instanceof PgExecutionLease.LeaseLostError
                  ? Effect.logWarning("Session lease lost; stopping local execution", { sessionID }).pipe(
                      Effect.as("lost" as const),
                    )
                  : Effect.fail(error),
              ),
            )
            const outcome = yield* Effect.race(run, monitor)
            const released = yield* PgExecutionLease.release(scope, lease, TTL_MS, outcome === "cancelled")
            if (outcome === "cancelled" || outcome === "lost") break
            if (released === "continue") {
              const still = yield* PgExecutionLease.renew(scope, lease, TTL_MS)
              if (!still) break
              nextForce = false
              continue
            }
            break
          }
        }),
      )

    const coordinator = yield* SessionRunCoordinator.make<string, SessionRunner.RunError>({
      drain: Effect.fnUntraced(function* (key, force) {
        const [appID, userID, rawSessionID] = JSON.parse(key) as [string, string, string]
        const sessionID = SessionSchema.ID.make(rawSessionID)
        const tenant = appID ? { app_id: appID, user_id: userID } : undefined
        if (usePg && tenant && database) {
          yield* drainPg<SessionRunner.RunError>(sessionID, tenant, force)
          return
        }
        const drain = Effect.gen(function* () {
          const session = yield* store.get(sessionID)
          if (!session) return yield* Effect.die(`Session not found: ${sessionID}`)
          return yield* SessionRunner.Service.use((runner) => runner.run({ sessionID, force })).pipe(
            Effect.provide(locations.get(locationKey(session.location, tenant))),
            Effect.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
            ),
          )
        })
        return yield* tenant
          ? Effect.provideService(drain, PgTenant.TenantContext, tenant)
          : drain
      }),
    })

    const withKey = <A, E>(
      sessionID: SessionSchema.ID,
      run: (key: string) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.gen(function* () {
        const tenant = yield* currentTenant
        return yield* run(keyOf(sessionID, tenant))
      })

    return SessionExecution.Service.of({
      interrupt: (sessionID) =>
        withKey(sessionID, (key) =>
          Effect.gen(function* () {
            const tenant = yield* currentTenant
            if (usePg && tenant && database) {
              const scope = yield* asTenant(tenant, PgScope.accessWith(database))
              const cancelled = yield* PgExecutionLease.requestCancel(scope, sessionID)
              if (cancelled && cancelled.owner_id === instanceID()) {
                yield* coordinator.interrupt(key)
              }
              return
            }
            yield* coordinator.interrupt(key)
          }),
        ),
      resume: (sessionID) => withKey(sessionID, coordinator.run),
      wake: (sessionID) => withKey(sessionID, coordinator.wake),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(SessionStore.defaultLayer))
