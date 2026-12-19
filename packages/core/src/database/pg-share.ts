export * as PgShare from "./pg-share"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"
import { PgSession } from "./pg-session"

type ShareRow = {
  id: string
  secret: string
  url: string
}

export const get = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<ShareRow>(
    scope,
    `SELECT id, secret, url FROM ${PgScope.table(scope, "session_share")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((row) => (row ? { id: row.id, secret: row.secret, url: row.url } : undefined)))

export const upsert = (
  scope: PgScope.Scope,
  sessionID: string,
  share: { id: string; secret: string; url: string },
) =>
  Effect.gen(function* () {
    const sessionTimeCreated = yield* PgSession.sessionTimeCreated(scope, sessionID)
    const now = Date.now()
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session_share")}
         (app_id, user_id, session_id, session_time_created, id, secret, url, time_created, time_updated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       ON CONFLICT (app_id, user_id, session_id) DO UPDATE SET
         session_time_created = EXCLUDED.session_time_created,
         id = EXCLUDED.id,
         secret = EXCLUDED.secret,
         url = EXCLUDED.url,
         time_updated = EXCLUDED.time_updated`,
      [scope.tenant.app_id, scope.tenant.user_id, sessionID, sessionTimeCreated, share.id, share.secret, share.url, now],
    )
  })

export const remove = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "session_share")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )
