import { Effect, MutableHashMap, ScopedCache, Scope } from "effect"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { registerDisposer } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"

const TypeId = "~opencode/InstanceState"

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<string, A, E, R>
}

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  return (yield* WorkspaceRef) ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)

// `directory` alone is shared by every tenant in a PostgreSQL deployment.
// Cache entries therefore carry the tenant identity as well; callers without a
// tenant (SQLite, CLI, background fibers) keep the historical directory key.
const keyOf = (directory: string, tenant: PgTenant.Tenant | undefined) =>
  tenant ? `${directory}\u0000${PgTenant.tenantKey(tenant)}` : directory

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(Effect.map((tenant) => tenant._tag === "Some" ? tenant.value : undefined))

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const cache = yield* ScopedCache.make<string, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      lookup: () =>
        Effect.gen(function* () {
          return yield* init(yield* context)
        }),
    })
    const invalidateDirectory = (dir: string, tenant?: PgTenant.Tenant) =>
      Effect.gen(function* () {
        const state = cache.state
        if (state._tag === "Closed") return
        const key = keyOf(dir, tenant)
        yield* ScopedCache.invalidate(cache, key)
      })

    const off = registerDisposer((dir, tenant) => Effect.runPromise(invalidateDirectory(dir, tenant)))
    yield* Effect.addFinalizer(() => Effect.sync(off))

    return {
      [TypeId]: TypeId,
      cache,
    }
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* directory
    const key = keyOf(dir, yield* currentTenant)
    return yield* ScopedCache.get(self.cache, key)
  })

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* directory
    return yield* ScopedCache.has(self.cache, keyOf(dir, yield* currentTenant))
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* directory
    return yield* ScopedCache.invalidate(self.cache, keyOf(dir, yield* currentTenant))
  })

export * as InstanceState from "./instance-state"
