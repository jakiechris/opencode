export * as PgPermissionRequest from "./pg-permission-request"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

const NOW = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

export interface RequestRow {
  id: string
  session_id: string
  permission: string
  patterns: string[]
  metadata: unknown
  always: string[]
  tool: unknown
  state: "pending" | "approved" | "rejected" | "corrected" | "cancelled" | "expired"
  reply: string | null
  reply_message: string | null
}

export interface GrantRow {
  permission: string
  pattern: string
  action: "allow" | "deny"
}

const normalize = (row: RequestRow): RequestRow => ({
  ...row,
  patterns: PgScope.parseJson<string[]>(row.patterns),
  metadata: PgScope.parseJson(row.metadata),
  always: PgScope.parseJson<string[]>(row.always),
  tool: PgScope.parseJson(row.tool),
})

export const grants = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.rows<GrantRow>(
    scope,
    `SELECT permission, pattern, action
     FROM ${PgScope.table(scope, "ns_session_permission_grant")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )

export const ask = (
  scope: PgScope.Scope,
  input: {
    id: string
    sessionID: string
    sessionTimeCreated: number
    permission: string
    patterns: string[]
    metadata?: unknown
    always: string[]
    tool?: unknown
    ownerID: string
    leaseEpoch?: number
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_permission_request")}
       (app_id, user_id, id, session_id, session_time_created, permission, patterns,
        metadata, always, tool, owner_id, owner_lease_epoch, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             'pending', ${NOW}, ${NOW})`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      input.sessionTimeCreated,
      input.permission,
      PgScope.json(input.patterns),
      PgScope.json(input.metadata ?? null),
      PgScope.json(input.always),
      PgScope.json(input.tool ?? null),
      input.ownerID,
      input.leaseEpoch ?? null,
    ],
  )

export const get = (scope: PgScope.Scope, id: string) =>
  PgScope.one<RequestRow>(
    scope,
    `SELECT id, session_id, permission, patterns, metadata, always, tool,
            state, reply, reply_message
     FROM ${PgScope.table(scope, "ns_permission_request")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const reply = (
  scope: PgScope.Scope,
  input: {
    id: string
    state: "approved" | "rejected" | "corrected"
    reply: string
    message?: string
  },
) =>
  PgScope.one<RequestRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_permission_request")}
     SET state = $4, reply = $5, reply_message = $6,
         responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND state = 'pending'
     RETURNING id, session_id, permission, patterns, metadata, always, tool,
               state, reply, reply_message`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.state,
      input.reply,
      input.message ?? null,
    ],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const rejectSession = (scope: PgScope.Scope, sessionID: string, exceptID?: string) =>
  PgScope.rows<RequestRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_permission_request")}
     SET state = 'rejected', reply = 'reject', responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND state = 'pending'
       AND ($4::text IS NULL OR id <> $4)
     RETURNING id, session_id, permission, patterns, metadata, always, tool,
               state, reply, reply_message`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, exceptID ?? null],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const addGrant = (
  scope: PgScope.Scope,
  input: {
    sessionID: string
    sessionTimeCreated: number
    permission: string
    pattern: string
    action: "allow" | "deny"
    sourceRequestID?: string
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_session_permission_grant")}
       (app_id, user_id, session_id, session_time_created, permission, pattern,
        grant_key, action, source_request_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${NOW})
     ON CONFLICT (app_id, user_id, session_id, grant_key) DO UPDATE
     SET action = EXCLUDED.action, source_request_id = EXCLUDED.source_request_id`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.sessionTimeCreated,
      input.permission,
      input.pattern,
      PgScope.json([input.permission, input.pattern]),
      input.action,
      input.sourceRequestID ?? null,
    ],
  )

export const cancelPending = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.rows<RequestRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_permission_request")}
     SET state = 'cancelled', responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND state = 'pending'
     RETURNING id, session_id, permission, patterns, metadata, always, tool,
               state, reply, reply_message`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const list = (scope: PgScope.Scope) =>
  PgScope.rows<RequestRow>(
    scope,
    `SELECT id, session_id, permission, patterns, metadata, always, tool,
            state, reply, reply_message
     FROM ${PgScope.table(scope, "ns_permission_request")}
     WHERE app_id = $1 AND user_id = $2 AND state = 'pending'
     ORDER BY created_at ASC`,
    [scope.tenant.app_id, scope.tenant.user_id],
  ).pipe(Effect.map((rows) => rows.map(normalize)))
