import type { Session } from "@opencode-ai/sdk/v2/client"
import type { useDialog } from "@opencode-ai/ui/context/dialog"
import { requestTenant } from "@/components/dialog-tenant"
import {
  forgetSessionTenant,
  rememberSessionTenant,
  sessionRecordTenant,
  sessionTenant,
  setActiveTenant,
  type Tenant,
  type TenantState,
} from "@/utils/tenant"

export class TenantRequiredError extends Error {
  constructor() {
    super("Tenant is required to load this session")
    this.name = "TenantRequiredError"
  }
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return
  if ("status" in error && typeof error.status === "number") return error.status
  if ("cause" in error && error.cause && typeof error.cause === "object") {
    const cause = error.cause as { status?: unknown; body?: unknown }
    if (typeof cause.status === "number") return cause.status
    return errorStatus(cause.body)
  }
  return undefined
}

function isSessionMissing(error: unknown) {
  if (errorStatus(error) === 404) return true
  if (!error || typeof error !== "object") return false
  const body =
    "cause" in error && error.cause && typeof error.cause === "object" && "body" in error.cause
      ? (error.cause as { body?: unknown }).body
      : error
  if (!body || typeof body !== "object") return false
  const record = body as { name?: unknown; _tag?: unknown }
  return record.name === "NotFoundError" || record._tag === "SessionNotFoundError"
}

export async function ensureSessionTenant(input: {
  server: string
  sessionID: string
  state: TenantState
  dialog: ReturnType<typeof useDialog>
  cached?: Session
  load: (tenant: Tenant) => Promise<Session>
}): Promise<{ tenant: Tenant; session: Session } | undefined> {
  if (input.state === "off") return undefined
  if (input.state === "unknown") return undefined

  const cachedTenant = sessionRecordTenant(input.cached)
  if (cachedTenant && input.cached) {
    rememberSessionTenant(input.server, input.sessionID, cachedTenant)
    setActiveTenant(input.server, cachedTenant)
    return { tenant: cachedTenant, session: input.cached }
  }

  const stored = sessionTenant(input.server, input.sessionID)
  let message: string | undefined
  let next = stored

  while (true) {
    const usingStored = next !== undefined
    const tenant = next
    next = undefined
    const selected =
      tenant ??
      (await requestTenant(input.dialog, {
        title: "Load session tenant",
        description: "Enter the trusted app_id and user_id that owns this session. Both fields are required.",
        confirmLabel: "Load session",
        error: message,
      }))
    if (!selected) return undefined
    if (!usingStored) forgetSessionTenant(input.server, input.sessionID)

    try {
      const session = await input.load(selected)
      const actual = sessionRecordTenant(session) ?? selected
      rememberSessionTenant(input.server, input.sessionID, actual)
      setActiveTenant(input.server, actual)
      return { tenant: actual, session }
    } catch (error) {
      if (!isSessionMissing(error)) throw error
      forgetSessionTenant(input.server, input.sessionID)
      if (usingStored) {
        message = "The saved tenant could not load this session. Enter its app_id and user_id again."
        continue
      }
      message = "Session not found for that tenant. Check app_id and user_id and try again."
    }
  }
}
