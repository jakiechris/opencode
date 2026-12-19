import { Database } from "@opencode-ai/core/database/database"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { LocationServiceMap, locationKey } from "@opencode-ai/core/location-layer"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { eq } from "drizzle-orm"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { InvalidRequestError, SessionNotFoundError } from "@opencode-ai/protocol/errors"
import type { LocationServices } from "../location"

export class SessionLocationMiddleware extends HttpApiMiddleware.Service<
  SessionLocationMiddleware,
  { provides: LocationServices }
>()("@opencode/HttpApiSessionLocation", {
  error: [InvalidRequestError, SessionNotFoundError],
}) {}

const decodeSessionID = Schema.decodeUnknownEffect(SessionV2.ID)

export const sessionLocationLayer = Layer.effect(
  SessionLocationMiddleware,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const locations = yield* LocationServiceMap

    return SessionLocationMiddleware.of((effect) =>
      Effect.gen(function* () {
        const route = yield* HttpRouter.RouteContext
        const sessionID = yield* decodeSessionID(route.params.sessionID).pipe(
          Effect.mapError(
            () =>
              new InvalidRequestError({
                message: "Invalid session ID",
                field: "sessionID",
              }),
          ),
        )
        const row =
          database.storage === "postgres"
            ? yield* PgScope.accessWith(database).pipe(
                Effect.flatMap((scope) =>
                  PgScope.one<{ directory: string; workspaceID: string | null }>(
                    scope,
                    `SELECT directory, workspace_id AS "workspaceID"
                     FROM ${PgScope.table(scope, "session")}
                     WHERE app_id = $1 AND user_id = $2 AND id = $3
                       AND time_created >= $4 AND time_created < $5
                     LIMIT 1`,
                    [
                      scope.tenant.app_id,
                      scope.tenant.user_id,
                      sessionID,
                      scope.window.timeFrom,
                      scope.window.timeTo,
                    ],
                  ),
                ),
                Effect.orDie,
              )
            : yield* db
                .select({ directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
                .from(SessionTable)
                .where(eq(SessionTable.id, sessionID))
                .get()
                .pipe(Effect.orDie)
        if (!row)
          return yield* new SessionNotFoundError({
            sessionID,
            message: `Session not found: ${sessionID}`,
          })

        const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
        return yield* effect.pipe(
          Effect.provide(
            locations.get(
              locationKey(
                Location.Ref.make({
                  directory: AbsolutePath.make(row.directory),
                  workspaceID: row.workspaceID ? WorkspaceV2.ID.make(row.workspaceID) : undefined,
                }),
                tenant,
              ),
            ),
          ),
        )
      }),
    )
  }),
)
