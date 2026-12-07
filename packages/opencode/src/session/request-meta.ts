// In-process copy of the latest request metadata written by the HTTP layer so
// the prompt path can skip re-reading the session row before calling the model.
const entries = new Map<string, Record<string, unknown>>()

export function set(sessionID: string, meta: Record<string, unknown>) {
  entries.set(sessionID, meta)
}

export function get(sessionID: string) {
  return entries.get(sessionID)
}

export function clear(sessionID: string) {
  entries.delete(sessionID)
}

export * as SessionRequestMeta from "./request-meta"
