export * as PgToolRun from "./pg-tool-run"

import { PgScope } from "./pg-scope"

const NOW = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

export const start = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly sessionTimeCreated: number
    readonly messageID: string
    readonly partID?: string
    readonly toolName: string
    readonly ownerID: string
    readonly leaseEpoch: number
    readonly startedAt: number
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_session_tool_run")} AS r
       (app_id, user_id, id, session_id, session_time_created, message_id, part_id,
        tool_name, state, owner_id, lease_epoch, started_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'running', $9, $10, $11, $11)
     ON CONFLICT (app_id, user_id, id) DO UPDATE
     SET session_id = EXCLUDED.session_id,
         session_time_created = EXCLUDED.session_time_created,
         message_id = EXCLUDED.message_id,
         part_id = EXCLUDED.part_id,
         tool_name = EXCLUDED.tool_name,
         state = 'running',
         owner_id = EXCLUDED.owner_id,
         lease_epoch = EXCLUDED.lease_epoch,
         started_at = EXCLUDED.started_at,
         completed_at = NULL,
         result = NULL,
         updated_at = EXCLUDED.updated_at`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      input.sessionTimeCreated,
      input.messageID,
      input.partID ?? null,
      input.toolName,
      input.ownerID,
      input.leaseEpoch,
      input.startedAt,
    ],
  )

export const progress = (scope: PgScope.Scope, id: string, result: unknown) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_tool_run")}
     SET result = $4::jsonb, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND state = 'running'`,
    [scope.tenant.app_id, scope.tenant.user_id, id, PgScope.json(result)],
  )

export const finish = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly state: "completed" | "failed" | "interrupted"
    readonly completedAt: number
    readonly result?: unknown
  },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_tool_run")}
     SET state = CASE WHEN state = 'interrupted' AND $4 = 'failed' THEN 'interrupted' ELSE $4 END,
         completed_at = $5,
         result = COALESCE($6::jsonb, result),
         updated_at = $5
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND state IN ('running', 'interrupted')`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.state,
      input.completedAt,
      input.result === undefined ? null : PgScope.json(input.result),
    ],
  )

export const markInterrupted = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_tool_run")}
     SET state = 'interrupted', completed_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND state = 'running'`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )

export const running = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.rows<{ id: string; session_id: string; tool_name: string; owner_id: string; lease_epoch: number }>(
    scope,
    `SELECT id, session_id, tool_name, owner_id, lease_epoch
     FROM ${PgScope.table(scope, "ns_session_tool_run")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND state = 'running'`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )
