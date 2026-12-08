import { Effect } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"
import { LogBody } from "@opencode-ai/core/observability/body"

// Boilerplate set by every browser/proxy hop. They never help debugging and
// dominate the header line, so drop them and keep the rest.
const NOISE_HEADERS = new Set([
  "host",
  "connection",
  "user-agent",
  "accept",
  "accept-encoding",
  "accept-language",
  "content-length",
  "origin",
  "referer",
  "cookie",
  "keep-alive",
])

function usefulHeaders(headers: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(headers).filter(([key, value]) => value !== undefined && !NOISE_HEADERS.has(key.toLowerCase())),
  )
}

// Log inbound HTTP requests and their responses. GET requests are front-end
// polling and asset fetches (health, permission, question, config, favicon,
// webmanifest, ...) and carry no debugging value, so only writes are logged.
// `request.text` is backed by Effect.cached inside Effect's HttpServerRequest,
// so reading it here does not consume the stream out from under the handler.
export const requestLogLayer = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest

      if (request.method === "GET") {
        return yield* effect
      }

      const started = Date.now()
      const index = request.url.indexOf("?")
      const query = index === -1 ? "" : request.url.slice(index + 1)

      const reqLogData: Record<string, string> = {}
      if (query) reqLogData.query = LogBody.clampBody(query)
      const headers = usefulHeaders(request.headers)
      if (Object.keys(headers).length > 0) reqLogData.headers = LogBody.clampBody(JSON.stringify(headers))
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
      if (body) reqLogData.body = LogBody.clampBody(body)

      yield* Effect.logInfo(`[→ request] ${request.method} ${request.url}`, reqLogData)

      const result = yield* effect

      yield* Effect.logInfo(`[← response] ${request.method} ${request.url} (${Date.now() - started}ms)`)

      return result
    }),
  { global: true },
)

