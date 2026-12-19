// Warmup area for one fixed, read-only `.opencode` shared by many sibling session
// directories.
//
// Products built here are shared by reference across every directory that resolves
// up to `state.root`, so nothing downstream may mutate them.
//
// Three fields, three lifetimes:
//   enabled   set true by a warmup request, never cleared by dispose, reset only by a
//             process restart. It records "warmup mode was requested", which is what
//             lets a directory tell "never enabled" (old logic) apart from "enabled
//             but cleared by dispose" (rebuild from disk).
//   root      the single confpath a warmup request named.
//   data      the products. Any dispose clears it; the next directory that resolves to
//             root rebuilds and fills it again.
import { existsSync } from "fs"
import path from "path"
import { Effect, Option } from "effect"
import { ProjectV2 } from "@opencode-ai/core/project"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import type { InstanceContext } from "./instance-context"

const state = {
  enabled: false,
  root: undefined as string | undefined,
  // Bumped by clear() so a build already in flight does not repopulate data that the
  // dispose just dropped. Separate epochs keep one tenant's dispose from aborting
  // another tenant's in-flight build.
  epochs: new Map<string, number>(),
  data: new Map<string, unknown>(),
  // Single flight per product: concurrent sibling directories join the first build.
  inflight: new Map<string, unknown>(),
  runs: new Map<string, unknown>(),
  building: 0,
}

function partOf(tenant: PgTenant.Tenant | undefined) {
  return tenant ? PgTenant.tenantKey(tenant) : ""
}

function epochOf(part: string) {
  return state.epochs.get(part) ?? 0
}

function bump(part: string) {
  state.epochs.set(part, epochOf(part) + 1)
}

export function enter(root: string) {
  state.enabled = true
  state.root = root
  state.epochs.clear()
  state.data = new Map()
}

export function clear(tenant?: PgTenant.Tenant) {
  if (!tenant) {
    bump("")
    state.data.clear()
    return
  }
  const part = partOf(tenant)
  bump(part)
  const suffix = `\u0000${part}`
  for (const key of state.data.keys()) {
    if (key.endsWith(suffix)) state.data.delete(key)
  }
}

export function isEnabled() {
  return state.enabled && state.root !== undefined
}

export function peek<A>(name: string) {
  return state.data.get(name) as A | undefined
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
    const root = state.root
    if (!state.enabled || root === undefined) return yield* build()
    const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
    const part = partOf(tenant)
    const cacheKey = tenant ? `${name}\u0000${part}` : name
    if (nearest(ctx) !== root) {
      yield* Effect.logDebug("[warmup] bypass: different root", { product: name, directory: ctx.directory })
      return yield* build()
    }
    if (hasLocalConfig(ctx.directory, root)) {
      yield* Effect.logDebug("[warmup] bypass: local config", { product: name, directory: ctx.directory })
      return yield* build()
    }
    if (state.data.has(cacheKey)) {
      yield* Effect.logInfo("[warmup] reused", { product: name, directory: ctx.directory })
      return state.data.get(cacheKey) as A
    }

    const existing = state.inflight.get(cacheKey) as Effect.Effect<A, E, R> | undefined
    if (existing) return yield* existing

    const cached = yield* Effect.cached(
      Effect.gen(function* () {
        yield* Effect.logInfo("[warmup] building", { product: name, directory: ctx.directory })
        const epoch = epochOf(part)
        const value = yield* build()
        if (state.enabled && state.root === root && epochOf(part) === epoch) state.data.set(cacheKey, value)
        return value
      }),
    )
    state.inflight.set(cacheKey, cached)
    return yield* cached.pipe(
      Effect.onExit(() =>
        Effect.sync(() => {
          if (state.inflight.get(cacheKey) === cached) state.inflight.delete(cacheKey)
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
