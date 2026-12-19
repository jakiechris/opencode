export * as PgPermission from "./pg-permission"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

export type Row = {
  id: string
  project_id: string
  action: string
  resource: string
}

export const list = (scope: PgScope.Scope, projectID?: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT id, project_id, action, resource FROM ${PgScope.table(scope, "permission")}
     WHERE app_id = $1 AND user_id = $2
       ${projectID === undefined ? "" : "AND project_id = $3"}`,
    projectID === undefined
      ? [scope.tenant.app_id, scope.tenant.user_id]
      : [scope.tenant.app_id, scope.tenant.user_id, projectID],
  )

export const add = (scope: PgScope.Scope, input: {
  readonly projectID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly id: () => string
}) =>
  Effect.forEach(
    input.resources,
    (resource) => {
      const now = Date.now()
      return PgScope.execute(
        scope,
        `INSERT INTO ${PgScope.table(scope, "permission")}
           (app_id, user_id, id, project_id, action, resource, time_created, time_updated)
         SELECT $1, $2, $7, $3, $4, $5, $6, $6
         WHERE NOT EXISTS (
           SELECT 1 FROM ${PgScope.table(scope, "permission")}
           WHERE app_id = $1 AND user_id = $2 AND project_id = $3 AND action = $4 AND resource = $5
         )`,
        [scope.tenant.app_id, scope.tenant.user_id, input.projectID, input.action, resource, now, input.id()],
      )
    },
    { discard: true },
  )

export const remove = (scope: PgScope.Scope, id: string) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "permission")} WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  )
