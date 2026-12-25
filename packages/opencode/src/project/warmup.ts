// Warmup area for one fixed, read-only `.opencode` shared by many sibling session
// directories.
//
// Products built here are shared by reference across every directory that resolves
// up to a warmed root, so nothing downstream may mutate them.
//
// Two lifetimes:
//   roots     set of `.opencode` roots warmed on this Pod. A warmup request only
//             adds its root; dispose never removes it, reset only by a process
//             restart. It records "warmup mode was requested".
//   data      the products. Any dispose clears the affected tenant/root entries;
//             the next directory that resolves to a warmed root rebuilds and fills
//             them again. Multiple roots within one Pod coexist without clobbering
//             each other.
import { existsSync } from "fs"
import path from "path"
import { Effect, Option } from "effect"
import { ProjectV2 } from "@opencode-ai/core/project"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import type { InstanceContext } from "./instance-context"

const state = {
  roots: new Set<string>(),
  rootEpochs: new Map<string, number>(),
  epochs: new Map<string, number>(),
  data: new Map<string, { root: string; part: string; value: unknown }>(),
  // Single flight per product: concurrent sibling directories join the first build.
  inflight: new Map<string, unknown>(),
  runs: new Map<string, unknown>(),
  building: 0,
}

function partOf(tenant: PgTenant.Tenant | undefined) {
  return tenant ? PgTenant.tenantKey(tenant) : ""
}

function rootEpoch(root: string) {
  return state.rootEpochs.get(root) ?? 0
}

function epochOf(root: string, part: string) {
  return state.epochs.get(`${root}\u0000${part}`) ?? 0
}

function epochKey(root: string, part: string) {
  return `${rootEpoch(root)}:${epochOf(root, part)}`
}

function bumpRoot(root: string) {
  state.rootEpochs.set(root, rootEpoch(root) + 1)
}

function bumpPart(root: string, part: string) {
  const key = `${root}\u0000${part}`
  state.epochs.set(key, (state.epochs.get(key) ?? 0) + 1)
}

function dataKey(root: string, part: string, name: string) {
  return `${root}\u0000${part}\u0000${name}`
}

export function enter(root: string) {
  state.roots.add(root)
  bumpRoot(root)
  for (const key of [...state.data.keys()]) {
    if (key.startsWith(`${root}\u0000`)) state.data.delete(key)
  }
}

export function clear(tenant?: PgTenant.Tenant) {
  if (!tenant) {
    state.data.clear()
    for (const root of state.roots) bumpRoot(root)
    for (const key of [...state.epochs.keys()]) {
      state.epochs.set(key, (state.epochs.get(key) ?? 0) + 1)
    }
    return
  }
  const part = partOf(tenant)
  for (const [key, entry] of state.data) {
    if (entry.part === part) state.data.delete(key)
  }
  for (const root of state.roots) bumpPart(root, part)
}

export function isEnabled() {
  return state.roots.size > 0
}

export function peek<A>(name: string) {
  for (const [key, entry] of state.data) {
    if (key.endsWith(`\u0000${name}`)) return entry.value as A
  }
  return undefined
}

// Config loading must not write while warming: `.opencode` is read-only and unchanged
// for the lifetime of the process, so there is nothing to back-fill.
export function readonly() {
  return state.building > 0
}

// Runs a warmup build with the read-only switch on.
export function build<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      state.building += 1
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        state.building -= 1
      }),
  )
}

// The nearest `.opencode` at or above the instance directory. Siblings of the same
// fixed tree all resolve to this one path.
export function nearest(ctx: InstanceContext) {
  const stop = ctx.worktree
  let current = ctx.directory
  while (true) {
    const candidate = path.join(current, ".opencode")
    if (existsSync(candidate)) return candidate
    if (stop === current) return undefined
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

// A config file below `root` would make the products differ per directory, so a
// directory that has one takes the old path instead of the shared one.
function hasLocalConfig(directory: string, root: string) {
  // Only levels strictly below root: root's own opencode.json is part of the shared
  // products, not a per-directory override.
  let current = directory
  while (current !== root) {
    if (existsSync(path.join(current, "opencode.json")) || existsSync(path.join(current, "opencode.jsonc")))
      return true
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
  return false
}

// A directory-independent context for `root`. The warmup request reads the products
// once through it; every sibling session directory that resolves to `root` reuses them.
export function context(root: string): InstanceContext {
  const worktree = path.parse(root).root
  return {
    directory: root,
    worktree,
    project: {
      id: ProjectV2.ID.global,
      worktree,
      sandboxes: [],
      time: { created: 0, updated: 0 },
    },
  }
}

// Called from each service's InstanceState init. On a hit the shared object is
// returned without touching the per-directory cache.
export function get<A, E, R>(
  name: string,
  ctx: InstanceContext,
  build: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const root = nearest(ctx)
    if (root === undefined || !state.roots.has(root)) return yield* build()
    const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
    const part = partOf(tenant)
    const cacheKey = dataKey(root, part, name)
    if (hasLocalConfig(ctx.directory, root)) {
      yield* Effect.logDebug("[warmup] bypass: local config", { product: name, directory: ctx.directory })
      return yield* build()
    }
    const cached = state.data.get(cacheKey)
    if (cached) {
      yield* Effect.logInfo("[warmup] reused", { product: name, directory: ctx.directory })
      return cached.value as A
    }

    const existing = state.inflight.get(cacheKey) as Effect.Effect<A, E, R> | undefined
    if (existing) return yield* existing

    const built = yield* Effect.cached(
      Effect.gen(function* () {
        yield* Effect.logInfo("[warmup] building", { product: name, directory: ctx.directory })
        const epoch = epochKey(root, part)
        const value = yield* build()
        if (state.roots.has(root) && epochKey(root, part) === epoch) {
          state.data.set(cacheKey, { root, part, value })
        }
        return value
      }),
    )
    state.inflight.set(cacheKey, built)
    return yield* built.pipe(
      Effect.onExit(() =>
        Effect.sync(() => {
          if (state.inflight.get(cacheKey) === built) state.inflight.delete(cacheKey)
        }),
      ),
    )
  })
}

// One warmup request per confpath at a time; later callers join the first.
export function singleflight<A, E, R>(key: string, build: () => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
    const scopedKey = tenant ? `${partOf(tenant)}\u0000${key}` : key
    const existing = state.runs.get(scopedKey) as Effect.Effect<A, E, R> | undefined
    if (existing) return yield* existing

    const cached = yield* Effect.cached(build())
    state.runs.set(scopedKey, cached)
    return yield* cached.pipe(
      Effect.onExit(() =>
        Effect.sync(() => {
          if (state.runs.get(scopedKey) === cached) state.runs.delete(scopedKey)
        }),
      ),
    )
  })
}

export * as Warmup from "./warmup"
