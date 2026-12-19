import { Cause, Effect, Exit } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"
import { LogBody } from "@opencode-ai/core/observability/body"

function isTextualContentType(contentType: string) {
  if (!contentType) return false
  const lower = contentType.toLowerCase()
  return (
    lower.startsWith("text/") ||
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("javascript") ||
    lower.includes("x-www-form-urlencoded")
  )
}

// The compression middleware may already have encoded the response by the time
// this outer logger sees it. Decode compressed text before formatting it so the
// log contains UTF-8 rather than gzip bytes decoded as replacement characters.
function decodeText(bytes: Uint8Array, encoding: string) {
  const normalized = encoding.trim().toLowerCase()
  if (!normalized || normalized === "identity") return new TextDecoder().decode(bytes)
  try {
    if (normalized === "gzip" || normalized === "x-gzip") return new TextDecoder().decode(gunzipSync(bytes))
    if (normalized === "deflate") return new TextDecoder().decode(inflateSync(bytes))
    if (normalized === "br") return new TextDecoder().decode(brotliDecompressSync(bytes))
  } catch {
    return `<${encoding} body: ${bytes.byteLength} bytes>`
  }
  return `<${encoding} body: ${bytes.byteLength} bytes>`
}

// Read a response body that is already fully materialized. Streaming bodies
// (SSE, file downloads) are left untouched so we never consume the stream the
// client is about to receive.
function responseBody(response: HttpServerResponse.HttpServerResponse): string | undefined {
  const body = response.body
  if (body._tag === "Raw" && typeof body.body === "string") return body.body
  if (body._tag !== "Uint8Array") return undefined

  const contentType = response.headers["content-type"] ?? body.contentType ?? ""
  if (!isTextualContentType(contentType)) {
    return contentType ? `<binary ${contentType}: ${body.body.byteLength} bytes>` : undefined
  }

  return decodeText(body.body, response.headers["content-encoding"] ?? "")
}

// Static UI files and read-only frontend bootstrap/polling endpoints. They are
// high-volume and carry no operational signal, so keep them out of the log.
const QUIET_PATHS = new Set([
  "/",
  "/global/health",
  "/global/config",
  "/global/event",
  "/config",
  "/path",
  "/project",
  "/project/current",
  "/command",
  "/question",
  "/provider",
  "/agent",
  "/permission",
  "/mcp",
  "/session/status",
  "/site.webmanifest",
  "/web-app-manifest-192x192.png",
  "/web-app-manifest-512x512.png",
  "/favicon.ico",
  "/favicon-v3.ico",
  "/favicon-v3.svg",
])

function requestPath(url: string) {
  const index = url.indexOf("?")
  return index === -1 ? url : url.slice(0, index)
}

function quietRequest(method: string, url: string) {
  if (method === "HEAD") return true
  if (method !== "GET") return false
  const path = requestPath(url)
  if (path.startsWith("/assets/")) return true
  return QUIET_PATHS.has(path)
}

// Log inbound HTTP requests and their responses, including failures.
// `request.text` is backed by Effect.cached inside Effect's HttpServerRequest,
// so reading it here does not consume the stream out from under the handler.
export const requestLogLayer = HttpRouter.middleware(
  (effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest

      if (quietRequest(request.method, request.url)) {
        return yield* effect
      }

      const started = Date.now()
      const reqLogData: Record<string, string> = {}
      const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
      if (body) reqLogData.body = LogBody.clampBody(body)

      yield* Effect.logInfo(`[→ request] ${request.method} ${request.url}`, reqLogData)

      const exit = yield* Effect.exit(effect)
      const elapsed = Date.now() - started
      const resLogData: Record<string, string> = {}

      if (Exit.isSuccess(exit)) {
        const result = exit.value
        if (HttpServerResponse.isHttpServerResponse(result)) {
          resLogData.status = String(result.status)
          const text = responseBody(result)
          if (text) resLogData.body = LogBody.clampBody(text)
        }
        yield* Effect.logInfo(`[← response] ${request.method} ${request.url} (${elapsed}ms)`, resLogData)
        return result
      }

      resLogData.cause = LogBody.clampBody(Cause.pretty(exit.cause))
      yield* Effect.logError(`[← response] ${request.method} ${request.url} (${elapsed}ms)`, resLogData)
      return yield* Effect.failCause(exit.cause)
    }),
  { global: true },
)
