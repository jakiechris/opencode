import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { PgWindow } from "@opencode-ai/core/database/pg-window"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { ForbiddenError, InvalidRequestError, SessionNotFoundError } from "@opencode-ai/protocol/errors"
import { TenantMiddleware } from "@opencode-ai/protocol/middleware/tenant"
import { Effect, Layer, Option } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"

function windowField(message: string) {
  if (message.startsWith("time_from")) return "time_from"
  if (message.startsWith("time_to")) return "time_to"
  return undefined
}

function ptyConnectTicket(method: string, url: URL) {
  if (method.toUpperCase() !== "GET") return
  if (!/^\/(?:api\/)?pty\/[^/]+\/connect$/.test(url.pathname)) return
  const ticket = url.searchParams.get("ticket")
  if (ticket === null) return
  return ticket
}

export const tenantLayer = Layer.effect(
  TenantMiddleware,
  Effect.gen(function* () {
    const database = yield* Database.Service

    if (database.storage !== "postgres") {
      return TenantMiddleware.of((effect) =>
        effect.pipe(
          Effect.provideService(PgTenant.TenantContext, undefined),
          Effect.provideService(PgScope.WindowContext, undefined),
        ),
      )
    }

    const pg = database.pg!
    return TenantMiddleware.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        if (PgTenant.isTenantExempt(request.method, url.pathname)) {
          return yield* effect.pipe(
            Effect.provideService(PgTenant.TenantContext, undefined),
            Effect.provideService(PgScope.WindowContext, undefined),
          )
        }
        const route = yield* HttpRouter.RouteContext
        const raw = request.headers["x-message-meta"]
        const ticket = ptyConnectTicket(request.method, url)
        let ticketTenant: PgTenant.Tenant | undefined
        if (ticket !== undefined) {
          const tickets = Option.getOrUndefined(yield* Effect.serviceOption(PtyTicket.Service))
          if (!tickets) return yield* new ForbiddenError({ message: "Invalid PTY connect ticket" })
          const stored = yield* tickets.peek({ ticket }).pipe(Effect.orDie)
          const ptyID = route.params?.ptyID
          if (!stored?.tenant || (typeof ptyID === "string" && String(stored.ptyID) !== ptyID)) {
            return yield* new ForbiddenError({ message: "Invalid PTY connect ticket" })
          }
          ticketTenant = stored.tenant
        }
        let parsed: PgTenant.ParsedHeader
        if (ticketTenant && raw === undefined) {
          parsed = { tenant: ticketTenant, metadata: {} }
        } else {
          try {
            parsed = PgTenant.parseHeader(raw)
          } catch (error) {
            if (error instanceof PgTenant.TenantError) {
              return yield* new InvalidRequestError({
                message: error.message,
                kind: "Header",
                field: "x-message-meta",
              })
            }
            throw error
          }
        }
        if (ticketTenant && !PgTenant.sameTenant(parsed.tenant, ticketTenant)) {
          return yield* new ForbiddenError({ message: "Tenant does not match PTY connect ticket" })
        }

        let window: PgWindow.Range
        try {
          window = PgWindow.resolve(
            pg.config.recentMonths,
            Date.now(),
            url.searchParams.get("time_from"),
            url.searchParams.get("time_to"),
          )
        } catch (error) {
          if (error instanceof PgWindow.WindowError) {
            return yield* Effect.fail(
              new InvalidRequestError({ message: error.message, kind: "Query", field: windowField(error.message) }),
            )
          }
          throw error
        }

        const sessionID = route.params?.sessionID
        if (typeof sessionID === "string" && sessionID.length > 0) {
          const scope = {
            client: pg,
            config: pg.config,
            tenant: parsed.tenant,
            window,
            executor: pg.sql,
            inTransaction: false,
          } satisfies PgScope.Scope
          const row = yield* PgScope.one<{ id: string }>(
            scope,
            `SELECT id FROM ${PgScope.table(scope, "session")}
             WHERE app_id = $1 AND user_id = $2 AND id = $3
               AND time_created >= $4 AND time_created < $5
             LIMIT 1`,
            [parsed.tenant.app_id, parsed.tenant.user_id, sessionID, window.timeFrom, window.timeTo],
          ).pipe(Effect.orDie)
          if (!row) {
            return yield* Effect.fail(
              new SessionNotFoundError({ sessionID, message: `Session not found: ${sessionID}` }),
            )
          }
        }

        return yield* effect.pipe(
          Effect.provideService(PgTenant.TenantContext, parsed.tenant),
          Effect.provideService(PgScope.WindowContext, window),
        )
      }),
    )
  }),
)
