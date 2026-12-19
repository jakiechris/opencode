export type Tenant = {
  app_id: string
  user_id: string
}

export type TenantState = "unknown" | "required" | "off"

const TENANT_FIELD = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const BINDINGS_KEY = "opencode.tenant.bindings.v1"
const ACTIVE_KEY = "opencode.tenant.active.v1"

export function isValidTenantField(value: string) {
  return TENANT_FIELD.test(value)
}

export function isValidTenant(value: { app_id?: unknown; user_id?: unknown }): value is Tenant {
  return (
    typeof value.app_id === "string" &&
    typeof value.user_id === "string" &&
    isValidTenantField(value.app_id) &&
    isValidTenantField(value.user_id)
  )
}

export function encodeTenantHeader(tenant: Tenant) {
  return JSON.stringify({ app_id: tenant.app_id, user_id: tenant.user_id })
}

export function parseTenantHeader(raw: string | null | undefined): Tenant | undefined {
  if (!raw) return
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
    const value = parsed as Record<string, unknown>
    if (!isValidTenant(value)) return
    return { app_id: value.app_id, user_id: value.user_id }
  } catch {
    return
  }
}

type Bindings = Record<string, Record<string, Tenant>>
type Active = Record<string, Tenant>

function readJson<T>(key: string): T | undefined {
  try {
    if (typeof localStorage === "undefined") return
    const raw = localStorage.getItem(key)
    if (!raw) return
    return JSON.parse(raw) as T
  } catch {
    return
  }
}

function writeJson(key: string, value: unknown) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

function normalizeServer(server: string) {
  return server.replace(/\/+$/, "")
}

function loadBindings(): Bindings {
  return readJson<Bindings>(BINDINGS_KEY) ?? {}
}

function saveBindings(value: Bindings) {
  writeJson(BINDINGS_KEY, value)
}

function loadActive(): Active {
  return readJson<Active>(ACTIVE_KEY) ?? {}
}

function saveActive(value: Active) {
  writeJson(ACTIVE_KEY, value)
}

export function rememberSessionTenant(server: string, sessionID: string, tenant: Tenant) {
  if (!sessionID || !isValidTenant(tenant)) return
  const all = loadBindings()
  const key = normalizeServer(server)
  const current = all[key] ?? {}
  const existing = current[sessionID]
  if (existing && existing.app_id === tenant.app_id && existing.user_id === tenant.user_id) return
  current[sessionID] = { app_id: tenant.app_id, user_id: tenant.user_id }
  all[key] = current
  saveBindings(all)
}

export function forgetSessionTenant(server: string, sessionID: string) {
  if (!sessionID) return
  const all = loadBindings()
  const key = normalizeServer(server)
  const current = all[key]
  if (!current || !(sessionID in current)) return
  delete current[sessionID]
  all[key] = current
  saveBindings(all)
}

export function sessionTenant(server: string, sessionID: string): Tenant | undefined {
  const all = loadBindings()
  const found = all[normalizeServer(server)]?.[sessionID]
  return found && isValidTenant(found) ? found : undefined
}

export function sessionTenants(server: string): Tenant[] {
  const all = loadBindings()
  const entries = Object.values(all[normalizeServer(server)] ?? {})
  const seen = new Map<string, Tenant>()
  for (const item of entries) {
    if (!isValidTenant(item)) continue
    seen.set(`${item.app_id}\0${item.user_id}`, { app_id: item.app_id, user_id: item.user_id })
  }
  return [...seen.values()]
}

const activeListeners = new Map<string, Set<() => void>>()

export function onActiveTenantChange(server: string, listener: () => void) {
  const key = normalizeServer(server)
  const listeners = activeListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  activeListeners.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) activeListeners.delete(key)
  }
}

export function sessionRecordTenant(value: { app_id?: unknown; user_id?: unknown } | undefined) {
  if (!value) return undefined
  const tenant = { app_id: value.app_id, user_id: value.user_id }
  return isValidTenant(tenant) ? { app_id: tenant.app_id, user_id: tenant.user_id } : undefined
}

export function setActiveTenant(server: string, tenant: Tenant | undefined) {
  if (!tenant || !isValidTenant(tenant)) return
  const key = normalizeServer(server)
  const previous = activeTenant(server)
  if (sameTenant(previous, tenant)) return
  const all = loadActive()
  all[key] = { app_id: tenant.app_id, user_id: tenant.user_id }
  saveActive(all)
  for (const listener of [...(activeListeners.get(key) ?? [])]) listener()
}

export function clearActiveTenant(server: string) {
  const key = normalizeServer(server)
  if (activeTenant(server) === undefined) return
  const all = loadActive()
  delete all[key]
  saveActive(all)
  for (const listener of [...(activeListeners.get(key) ?? [])]) listener()
}

export function activeTenant(server: string): Tenant | undefined {
  const found = loadActive()[normalizeServer(server)]
  return found && isValidTenant(found) ? found : undefined
}

const tenantStates = new Map<string, TenantState>()
const stateListeners = new Map<string, Set<() => void>>()

export function setTenantState(server: string, state: TenantState) {
  const key = normalizeServer(server)
  const previous = tenantStates.get(key) ?? "unknown"
  if (previous === state) return
  tenantStates.set(key, state)
  for (const listener of [...(stateListeners.get(key) ?? [])]) listener()
}

export function setTenantRequired(server: string, value: boolean) {
  setTenantState(server, value ? "required" : "off")
}

export function tenantState(server: string): TenantState {
  return tenantStates.get(normalizeServer(server)) ?? "unknown"
}

export function tenantRequired(server: string) {
  return tenantState(server) === "required"
}

export function tenantReady(server: string) {
  const state = tenantState(server)
  if (state === "off") return true
  return state === "required" && activeTenant(server) !== undefined
}

export function onTenantStateChange(server: string, listener: () => void) {
  const key = normalizeServer(server)
  const listeners = stateListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  stateListeners.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) stateListeners.delete(key)
  }
}

export function sameTenant(left: Tenant | undefined, right: Tenant | undefined) {
  if (left === undefined || right === undefined) return left === right
  return left.app_id === right.app_id && left.user_id === right.user_id
}

export function isTenantExempt(url: URL, method: string) {
  const path = url.pathname
  const verb = method.toUpperCase()
  if (
    verb === "GET" &&
    (path === "/global/health" ||
      path === "/doc" ||
      path === "/site.webmanifest" ||
      path === "/web-app-manifest-192x192.png" ||
      path === "/web-app-manifest-512x512.png")
  ) {
    return true
  }
  if (
    path === "/global/config" ||
    path === "/global/dispose" ||
    path === "/global/warmup" ||
    path === "/global/upgrade" ||
    path === "/control" ||
    path.startsWith("/control/")
  ) {
    return true
  }
  if (verb === "POST" && path === "/log") return true
  if ((verb === "PUT" || verb === "DELETE") && /^\/auth\/[^/]+$/.test(path)) return true
  return false
}

function parseBodySessionID(body: string | undefined) {
  if (!body) return
  try {
    const parsed = JSON.parse(body) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
    const value = (parsed as Record<string, unknown>).sessionID
    if (typeof value === "string" && value) return value
  } catch {}
  return undefined
}

function requestInfo(input: RequestInfo | URL, init?: RequestInit) {
  const request = input instanceof Request
  if (request) {
    return { url: new URL(input.url), method: input.method, body: undefined as string | undefined }
  }
  const url = new URL(typeof input === "string" ? input : input.toString())
  return { url, method: init?.method?.toUpperCase() ?? "GET", body: typeof init?.body === "string" ? init.body : undefined }
}

function sessionIDFromRequest(url: URL, body?: string) {
  const path = url.pathname
  const match = path.match(/\/(?:api\/)?session\/([^/]+)/)
  if (match?.[1]?.startsWith("ses")) return decodeURIComponent(match[1])
  const query = url.searchParams.get("sessionID")
  if (query) return query
  return parseBodySessionID(body)
}

async function requestBodySessionID(request: Request) {
  if (!request.body || request.bodyUsed) return undefined
  const type = request.headers.get("content-type") ?? ""
  if (!type.toLowerCase().includes("application/json")) return undefined
  try {
    return parseBodySessionID(await request.clone().text())
  } catch {
    return undefined
  }
}

function isSessionCreate(url: URL, method: string) {
  return method === "POST" && /\/(?:api\/)?session\/?$/.test(url.pathname)
}

function harvest(response: Response, server: string) {
  const type = response.headers.get("content-type") ?? ""
  if (!type.toLowerCase().includes("application/json")) return
  void response
    .clone()
    .json()
    .then((payload) => {
      // Session bindings are only restored from top-level session records
      // (detail or list items), never from nested fields such as metadata.
      const items = Array.isArray(payload) ? payload : [payload]
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue
        const record = item as Record<string, unknown>
        if (typeof record.id !== "string") continue
        const tenant = sessionRecordTenant(record)
        if (!tenant) continue
        rememberSessionTenant(server, record.id, tenant)
      }
    })
    .catch(() => {})
}

export function createTenantFetch(
  server: string,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
  forcedTenant?: Tenant,
) {
  const normalized = normalizeServer(server)
  const forced = forcedTenant && isValidTenant(forcedTenant)
    ? { app_id: forcedTenant.app_id, user_id: forcedTenant.user_id }
    : undefined
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined
    const info = requestInfo(input, init)
    const headers = new Headers(request ? request.headers : init?.headers)
    if (request && init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    }
    const rawHeader = headers.get("x-message-meta")
    const explicit = rawHeader === null ? undefined : parseTenantHeader(rawHeader)
    if (rawHeader !== null && !explicit) {
      return Promise.reject(new Error("Invalid tenant header x-message-meta"))
    }
    const bodySessionID = request ? await requestBodySessionID(request) : undefined
    const sessionID = sessionIDFromRequest(info.url, info.body) ?? bodySessionID
    const bound = sessionID ? sessionTenant(normalized, sessionID) : undefined
    const create = isSessionCreate(info.url, info.method)
    const exempt = isTenantExempt(info.url, info.method)
    const state = tenantState(normalized)

    if (explicit && bound && !sameTenant(explicit, bound)) {
      return Promise.reject(new Error(`Tenant does not match session binding for ${sessionID}`))
    }
    if (forced && explicit && !sameTenant(forced, explicit)) {
      return Promise.reject(new Error("Tenant does not match explicit x-message-meta header"))
    }
    if (forced && bound && !sameTenant(forced, bound)) {
      return Promise.reject(new Error(`Tenant does not match session binding for ${sessionID}`))
    }

    const tenant =
      bound ??
      explicit ??
      forced ??
      (sessionID || create ? undefined : activeTenant(normalized))

    if (!exempt && state !== "off" && !tenant) {
      if (sessionID) return Promise.reject(new Error(`Missing tenant binding for session ${sessionID}`))
      if (create) return Promise.reject(new Error("Missing tenant for session creation"))
      return Promise.reject(new Error("Missing tenant header x-message-meta"))
    }
    if (tenant && rawHeader === null) {
      headers.set("x-message-meta", encodeTenantHeader(tenant))
    }

    const next = new Request(info.url, {
      method: info.method,
      headers,
      body: request ? undefined : (init?.body as BodyInit | null | undefined),
      credentials: request ? request.credentials : init?.credentials,
      signal: request ? request.signal : init?.signal,
      redirect: request ? request.redirect : init?.redirect,
      mode: request ? request.mode : init?.mode,
      cache: request ? request.cache : init?.cache,
      referrer: request ? request.referrer : init?.referrer,
      integrity: request ? request.integrity : init?.integrity,
      keepalive: request ? request.keepalive : init?.keepalive,
    })
    if (request && request.body) {
      return baseFetch(new Request(request, { headers, signal: init?.signal ?? request.signal })).then((response) => {
        harvest(response, normalized)
        return response
      })
    }
    return baseFetch(next).then((response) => {
      harvest(response, normalized)
      return response
    })
  }
}

export function applyRequestHeader(headers: Headers, tenant: Tenant) {
  headers.set("x-message-meta", encodeTenantHeader(tenant))
}
