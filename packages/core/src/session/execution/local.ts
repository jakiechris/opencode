import { Cause, Effect, Layer, Option } from "effect"
import { PgTenant } from "../../database/pg-tenant"
import { LocationServiceMap, locationKey } from "../../location-layer"
import { SessionRunCoordinator } from "../run-coordinator"
import { SessionRunner } from "../runner"
import { SessionSchema } from "../schema"
import { SessionStore } from "../store"
import { SessionExecution } from "../execution"

/** Current-process routing for implicit-local Locations. Future remote placement belongs here. */
const keyOf = (sessionID: SessionSchema.ID, tenant: PgTenant.Tenant | undefined) =>
  JSON.stringify(tenant ? [tenant.app_id, tenant.user_id, sessionID] : ["", "", sessionID])

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(Effect.map(Option.getOrUndefined))

export const layer = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap
    const coordinator = yield* SessionRunCoordinator.make<string, SessionRunner.RunError>({
      drain: Effect.fnUntraced(function* (key, force) {
        const [appID, userID, rawSessionID] = JSON.parse(key) as [string, string, string]
        const sessionID = SessionSchema.ID.make(rawSessionID)
        const tenant = appID ? { app_id: appID, user_id: userID } : undefined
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
      interrupt: (sessionID) => withKey(sessionID, coordinator.interrupt),
      resume: (sessionID) => withKey(sessionID, coordinator.run),
      wake: (sessionID) => withKey(sessionID, coordinator.wake),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(SessionStore.defaultLayer))
