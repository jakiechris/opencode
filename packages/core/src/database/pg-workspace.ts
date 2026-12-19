export * as PgWorkspace from "./pg-workspace"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

export const updateTimeUsed = (scope: PgScope.Scope, workspaceID: string, timeUsed = Date.now()) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "workspace")}
     SET time_used = $4
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, workspaceID, timeUsed],
  )

const normalizeWorkspace = (row: Record<string, unknown>) => ({
  ...row,
  extra: PgScope.parseJson(row.extra),
})

export const insertWorkspace = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly type: string
    readonly branch?: string | null
    readonly name?: string | null
    readonly directory?: string | null
    readonly extra?: unknown
    readonly projectID: string
    readonly timeUsed: number
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "workspace")}
       (app_id, user_id, id, type, name, branch, directory, extra, project_id, time_used)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.type,
      input.name ?? "",
      input.branch ?? null,
      input.directory ?? null,
      input.extra === undefined || input.extra === null ? null : PgScope.json(input.extra),
      input.projectID,
      input.timeUsed,
    ],
  )

export const getWorkspace = (scope: PgScope.Scope, id: string) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "workspace")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalizeWorkspace(row) : undefined)))

export const listWorkspaces = (scope: PgScope.Scope, projectID: string) =>
  PgScope.rows<Record<string, unknown>>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "workspace")}
     WHERE app_id = $1 AND user_id = $2 AND project_id = $3
     ORDER BY id ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, projectID],
  ).pipe(Effect.map((rows) => rows.map(normalizeWorkspace)))

export const removeWorkspace = (scope: PgScope.Scope, id: string) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `DELETE FROM ${PgScope.table(scope, "workspace")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
     RETURNING *`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalizeWorkspace(row) : undefined)))
