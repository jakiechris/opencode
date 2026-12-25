import { Context, Effect, Exit } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"
import { PgSharedCache } from "@opencode-ai/core/database/pg-shared-cache"

export interface Collector {
  readonly record: (entry: PgSharedCache.AuditRecord) => void
  readonly log: (moment: string) => Effect.Effect<void>
}

export const Collector = Context.Reference<Collector | undefined>("~opencode/CacheAudit.Collector", {
  defaultValue: () => undefined,
})

function requestPath(url: string) {
  const index = url.indexOf("?")
  const value = index === -1 ? url : url.slice(0, index)
  return value.length > 1 ? value.replace(/\/+$/, "") : value
}

function momentOf(method: string, url: string) {
  const path = requestPath(url)
  if (method === "GET" && path === "/global/warmup") return "warmup"
  if (method === "POST" && path === "/session") return "session.create"
  if (method === "POST" && /^\/session\/[^/]+\/(message|prompt_async)$/.test(path)) return "message arrival"
  return undefined
}

function formatRecords(records: PgSharedCache.AuditRecord[]) {
  if (records.length === 0) return "no shared cache access"
  const grouped = new Map<string, Set<string>>()
  for (const record of records) {
    const outcome = `db:${record.dbPresent ? "yes" : "no"},disk:${record.diskVsDb},load:${record.source}`
    const values = grouped.get(record.namespace) ?? new Set<string>()
    values.add(outcome)
    grouped.set(record.namespace, values)
  }
  return [...grouped.entries()].map(([namespace, values]) => `${namespace}[${[...values].join("|")}]`).join(" ")
}

function collectorOf() {
  const records: PgSharedCache.AuditRecord[] = []
  const collector: Collector = {
    record: (entry) => {
      records.push(entry)
    },
    log: (moment) => Effect.logInfo(`[cache] ${moment}: ${formatRecords(records)}`),
  }
  return collector
}

export const cacheAuditLayer = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const moment = momentOf(request.method, request.url)
      if (!moment) return yield* effect

      const collector = collectorOf()
      const audited = effect.pipe(
        Effect.provideService(PgSharedCache.Audit, collector.record),
        Effect.provideService(Collector, collector),
      )
      const exit = yield* Effect.exit(audited)
      if (moment !== "message arrival" || requestPath(request.url).endsWith("/message")) {
        yield* collector.log(moment)
      }
      if (Exit.isSuccess(exit)) return exit.value
      return yield* Effect.failCause(exit.cause)
    }),
  { global: true },
)
