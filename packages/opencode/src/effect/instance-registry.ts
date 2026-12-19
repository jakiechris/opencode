import type { PgTenant } from "@opencode-ai/core/database/pg-tenant"

type Disposer = (directory: string, tenant?: PgTenant.Tenant) => Promise<void>
const disposers = new Set<Disposer>()

export function registerDisposer(disposer: Disposer) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

export async function disposeInstance(directory: string, tenant?: PgTenant.Tenant) {
  await Promise.allSettled([...disposers].map((disposer) => disposer(directory, tenant)))
}
