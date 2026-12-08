// Command output and provider payloads routinely run to megabytes, which would
// bury every other line in the log. Cap what gets written and say how much was
// dropped. Override with OPENCODE_LOG_BODY_LIMIT (0 disables the cap).
const DEFAULT_LIMIT = 500

export function bodyLimit() {
  const raw = process.env.OPENCODE_LOG_BODY_LIMIT
  if (raw === undefined) return DEFAULT_LIMIT
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_LIMIT
}

export function clampBody(input: string) {
  const limit = bodyLimit()
  if (limit === 0 || input.length <= limit) return input
  return `${input.slice(0, limit)}… [+${input.length - limit} more chars, raise OPENCODE_LOG_BODY_LIMIT to see them]`
}

export * as LogBody from "./body"
