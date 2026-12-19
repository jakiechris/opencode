import { PgTenant } from "@opencode-ai/core/database/pg-tenant"

// In-process copy of the latest request metadata written by the HTTP layer so
// the prompt path can skip re-reading the session row before calling the model.
const entries = new Map<string, Record<string, unknown>>()

const keyOf = (sessionID: string, tenant: PgTenant.Tenant | undefined) =>
  tenant ? `${PgTenant.tenantKey(tenant)}\u0000${sessionID}` : sessionID

export function set(sessionID: string, meta: Record<string, unknown>, tenant?: PgTenant.Tenant) {
  entries.set(keyOf(sessionID, tenant), meta)
}

export function get(sessionID: string, tenant?: PgTenant.Tenant) {
  return entries.get(keyOf(sessionID, tenant))
}

export function clear(sessionID: string, tenant?: PgTenant.Tenant) {
  entries.delete(keyOf(sessionID, tenant))
}

export * as SessionRequestMeta from "./request-meta"
