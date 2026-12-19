export * as PgCredential from "./pg-credential"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

export type Row = {
  id: string
  integration_id: string | null
  label: string
  value: unknown
  time_created: number
}

const normalize = (row: Row) => ({ ...row, value: PgScope.parseJson<unknown>(row.value) })

export const list = (scope: PgScope.Scope, integrationID?: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT id, integration_id, label, value, time_created FROM ${PgScope.table(scope, "credential")}
     WHERE app_id = $1 AND user_id = $2
       ${integrationID === undefined ? "" : "AND integration_id = $3"}
     ORDER BY time_created ASC`,
    integrationID === undefined
      ? [scope.tenant.app_id, scope.tenant.user_id]
      : [scope.tenant.app_id, scope.tenant.user_id, integrationID],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const get = (scope: PgScope.Scope, id: string) =>
  PgScope.one<Row>(
    scope,
    `SELECT id, integration_id, label, value, time_created FROM ${PgScope.table(scope, "credential")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const replaceIntegration = (scope: PgScope.Scope, input: {
  readonly id: string
  readonly integrationID: string
  readonly label: string
  readonly value: unknown
}) =>
  PgScope.transactionGenerator(scope, Effect.gen(function* () {
    yield* PgScope.execute(
      scope,
      `DELETE FROM ${PgScope.table(scope, "credential")}
       WHERE app_id = $1 AND user_id = $2 AND integration_id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, input.integrationID],
    )
    const now = Date.now()
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "credential")}
         (app_id, user_id, id, integration_id, label, value, time_created, time_updated)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.integrationID,
        input.label,
        PgScope.json(input.value),
        now,
        now,
      ],
    )
  }))

export const update = (scope: PgScope.Scope, id: string, updates: {
  readonly label?: string
  readonly value?: unknown
}) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "credential")}
     SET label = COALESCE($4, label),
         value = COALESCE($5::jsonb, value),
         time_updated = $6
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND ($4::text IS NOT NULL OR $5::jsonb IS NOT NULL)`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      id,
      updates.label ?? null,
      updates.value === undefined ? null : PgScope.json(updates.value),
      Date.now(),
    ],
  )

export const remove = (scope: PgScope.Scope, id: string) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "credential")} WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  )
