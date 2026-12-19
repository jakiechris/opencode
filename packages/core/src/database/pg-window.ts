export * as PgWindow from "./pg-window"

const HOUR = 3_600_000
const SHANGHAI_OFFSET = 8 * HOUR

export interface Range {
  timeFrom: number
  timeTo: number
}

export class WindowError extends Error {
  override name = "WindowError"
}

export function monthStart(year: number, month: number) {
  return Date.UTC(year, month - 1, 1) - SHANGHAI_OFFSET
}

export function monthBounds(year: number, month: number): Range {
  const next = month === 12 ? [year + 1, 1] : [year, month + 1]
  return { timeFrom: monthStart(year, month), timeTo: monthStart(next[0], next[1]) }
}

export function recent(recentMonths: number, nowMs = Date.now()): Range {
  if (!Number.isSafeInteger(recentMonths) || recentMonths < 1 || recentMonths > 36) {
    throw new WindowError("OPENCODE_PG_RECENT_MONTHS must be an integer between 1 and 36")
  }
  const shanghai = new Date(nowMs + SHANGHAI_OFFSET)
  const year = shanghai.getUTCFullYear()
  const month = shanghai.getUTCMonth() + 1
  const startIndex = year * 12 + (month - 1) - (recentMonths - 1)
  const startYear = Math.floor(startIndex / 12)
  const startMonth = (startIndex % 12) + 1
  const next = month === 12 ? [year + 1, 1] : [year, month + 1]
  return { timeFrom: monthStart(startYear, startMonth), timeTo: monthStart(next[0], next[1]) }
}

export function resolve(
  recentMonths: number,
  nowMs: number,
  timeFrom?: string | number | null,
  timeTo?: string | number | null,
): Range {
  const defaults = recent(recentMonths, nowMs)
  const from = timeFrom === undefined || timeFrom === null || timeFrom === "" ? defaults.timeFrom : parse(timeFrom, "time_from")
  const to = timeTo === undefined || timeTo === null || timeTo === "" ? defaults.timeTo : parse(timeTo, "time_to")
  if (from >= to) throw new WindowError("time_from must be less than time_to")
  return { timeFrom: from, timeTo: to }
}

function parse(value: string | number, name: string) {
  if (typeof value === "string") {
    if (!/^[0-9]+$/.test(value)) throw new WindowError(`${name} must be a UTC epoch millisecond integer`)
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed)) throw new WindowError(`${name} must be a UTC epoch millisecond integer`)
    return parsed
  }
  if (!Number.isSafeInteger(value) || value < 0) throw new WindowError(`${name} must be a UTC epoch millisecond integer`)
  return value
}
