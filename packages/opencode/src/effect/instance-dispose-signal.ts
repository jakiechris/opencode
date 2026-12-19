import { Effect } from "effect"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"

interface DisposeEntry {
  readonly promise: Promise<void>
  readonly resolve: () => void
}

// Per-directory (and, in PostgreSQL, per-tenant) dispose signal registry.
// One entry per instance that is either currently running or being disposed.
const registry = new Map<string, DisposeEntry>()

function keyOf(directory: string, tenant?: PgTenant.Tenant) {
  return tenant ? `${directory}\u0000${PgTenant.tenantKey(tenant)}` : directory
}

function getOrCreate(key: string): DisposeEntry {
  let entry = registry.get(key)
  if (!entry) {
    let resolve!: () => void
    const promise = new Promise<void>((res) => {
      resolve = res
    })
    entry = { promise, resolve }
    registry.set(key, entry)
  }
  return entry
}

/**
 * Signal that an instance is about to be disposed.
 * All awaitDisposing() callers for this instance unblock immediately.
 * Called by disposeContext BEFORE running disposers.
 */
export function signalDisposing(directory: string, tenant?: PgTenant.Tenant): void {
  getOrCreate(keyOf(directory, tenant)).resolve()
}

/**
 * Remove the entry after disposal is fully complete.
 * Called by disposeContext AFTER emitDisposed.
 */
export function clearDisposeSignal(directory: string, tenant?: PgTenant.Tenant): void {
  registry.delete(keyOf(directory, tenant))
}

/**
 * Returns an Effect that resolves (void) the moment the given instance begins
 * disposing. If the instance was already signalled before this is called, the
 * Effect resolves immediately (Promise already resolved).
 * Safe to use with Effect.race — never rejects.
 */
export function awaitDisposing(directory: string, tenant?: PgTenant.Tenant): Effect.Effect<void> {
  return Effect.promise(() => getOrCreate(keyOf(directory, tenant)).promise)
}
