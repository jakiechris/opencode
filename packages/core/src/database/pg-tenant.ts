export * as PgTenant from "./pg-tenant"

import { Context, Effect } from "effect"

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/

export interface Tenant {
  app_id: string
  user_id: string
}

export interface ParsedHeader {
  tenant: Tenant
  metadata: Record<string, unknown>
}

export class TenantError extends Error {
  override name = "TenantError"
  readonly status = 400
}

export class TenantContext extends Context.Service<TenantContext, Tenant | undefined>()(
  "@opencode/v2/TenantContext",
) {}

export class TenantMissingError extends Error {
  override name = "TenantMissingError"
  readonly status = 400
}

export function requireTenant() {
  return Effect.gen(function* () {
    const tenant = yield* TenantContext
    if (!tenant) return yield* Effect.fail(new TenantMissingError("tenant context is missing"))
    return tenant
  })
}

export function parseHeader(raw: string | null | undefined): ParsedHeader {
  if (raw === null || raw === undefined || raw === "") {
    throw new TenantError("x-message-meta header is required")
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    throw new TenantError("x-message-meta must be a valid JSON object")
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new TenantError("x-message-meta must be a JSON object")
  }
  const record = decoded as Record<string, unknown>
  const app_id = requireId(record["app_id"], "app_id")
  const user_id = requireId(record["user_id"], "user_id")
  // Preserve every field from x-message-meta, including tenant identifiers, so
  // session.metadata / plugin hook input.sessionMetadata contains the full
  // request metadata. Tenant isolation still uses the validated separate fields.
  const metadata = { ...record }
  return { tenant: { app_id, user_id }, metadata }
}

export function serializeHeader(tenant: Tenant, metadata: Record<string, unknown> = {}) {
  return JSON.stringify({ ...metadata, app_id: tenant.app_id, user_id: tenant.user_id })
}

// Keep a shallow copy so callers cannot mutate stored/reported metadata in
// place. All metadata keys (including app_id / user_id from x-message-meta) are
// preserved in session.metadata.
export function sanitizeMetadata(metadata: Record<string, unknown> | undefined) {
  if (metadata === undefined) return undefined
  return { ...metadata }
}

function requireId(value: unknown, name: string) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new TenantError(`${name} is missing or invalid`)
  }
  return value
}

const TENANT_EXEMPT_PATHS = new Set(["/global/health", "/global/config", "/global/dispose", "/global/upgrade"])
const ADMIN_ONLY_PATHS = new Set(["/log"])
const PUBLIC_UI_PATHS = new Set([
  "/site.webmanifest",
  "/web-app-manifest-192x192.png",
  "/web-app-manifest-512x512.png",
])

export function sameTenant(left: Tenant | undefined, right: Tenant | undefined) {
  return left !== undefined && right !== undefined && left.app_id === right.app_id && left.user_id === right.user_id
}

// Event/state scoping helper. SQLite runs without tenants on both sides, while
// PostgreSQL requires the observer and the observed value to carry the same
// tenant. A tenantless observer never sees tenant-scoped data.
export function matches(scope: Tenant | undefined, tenant: Tenant | undefined) {
  if (scope === undefined) return tenant === undefined
  return sameTenant(scope, tenant)
}

// Only truly global endpoints skip tenant resolution. Everything else, including
// /global/event, /event, /api/event, /api/health and /api/location, is tenant scoped.
export function isTenantExempt(method: string, pathname: string) {
  const verb = method.toUpperCase()
  if (verb === "GET" && (pathname === "/global/health" || pathname === "/doc" || PUBLIC_UI_PATHS.has(pathname))) return true
  if (TENANT_EXEMPT_PATHS.has(pathname)) return true
  if (pathname === "/control" || pathname.startsWith("/control/")) return true
  if (verb === "POST" && ADMIN_ONLY_PATHS.has(pathname)) return true
  if ((verb === "PUT" || verb === "DELETE") && /^\/auth\/[^/]+$/.test(pathname)) return true
  return false
}

export function tenantKey(tenant: Tenant) {
  return `${tenant.app_id}\u0000${tenant.user_id}`
}
