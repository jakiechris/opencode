export * as PgAccount from "./pg-account"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

const ACCOUNT_STATE_ID = 1

export type Row = {
  id: string
  email: string
  url: string
  access_token: string
  refresh_token: string
  token_expiry: number | null
  time_created: number
  time_updated: number
}

const ACCOUNT_COLUMNS = "id, email, url, access_token, refresh_token, token_expiry, time_created, time_updated"

const normalizeAccount = (row: Record<string, unknown>): Row => ({
  id: row.id as string,
  email: row.email as string,
  url: row.url as string,
  access_token: row.access_token as string,
  refresh_token: row.refresh_token as string,
  token_expiry: row.token_expiry === null || row.token_expiry === undefined ? null : Number(row.token_expiry),
  time_created: Number(row.time_created),
  time_updated: Number(row.time_updated),
})

function state(scope: PgScope.Scope, accountID: string, orgID: string | null) {
  return PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "account_state")}
       (app_id, user_id, id, active_account_id, active_org_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (app_id, user_id, id) DO UPDATE SET
       active_account_id = EXCLUDED.active_account_id,
       active_org_id = EXCLUDED.active_org_id`,
    [scope.tenant.app_id, scope.tenant.user_id, ACCOUNT_STATE_ID, accountID, orgID],
  )
}

export const current = (scope: PgScope.Scope) =>
  Effect.gen(function* () {
    const stateRow = yield* PgScope.one<{ active_account_id: string | null; active_org_id: string | null }>(
      scope,
      `SELECT active_account_id, active_org_id FROM ${PgScope.table(scope, "account_state")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, ACCOUNT_STATE_ID],
    )
    if (!stateRow?.active_account_id) return
    const account = yield* PgScope.one<Record<string, unknown>>(
      scope,
      `SELECT ${ACCOUNT_COLUMNS} FROM ${PgScope.table(scope, "account")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, stateRow.active_account_id],
    )
    if (!account) return
    return { ...normalizeAccount(account), active_org_id: stateRow.active_org_id ?? null }
  })

export const list = (scope: PgScope.Scope) =>
  PgScope.rows<Record<string, unknown>>(
    scope,
    `SELECT ${ACCOUNT_COLUMNS} FROM ${PgScope.table(scope, "account")}
     WHERE app_id = $1 AND user_id = $2`,
    [scope.tenant.app_id, scope.tenant.user_id],
  ).pipe(Effect.map((rows) => rows.map((row) => ({ ...normalizeAccount(row), active_org_id: null }))))

export const remove = (scope: PgScope.Scope, accountID: string) =>
  PgScope.transactionGenerator(
    scope,
    Effect.gen(function* () {
      const tx = yield* PgScope.childScope(scope)
      yield* PgScope.execute(
        tx,
        `UPDATE ${PgScope.table(tx, "account_state")}
         SET active_account_id = NULL, active_org_id = NULL
         WHERE app_id = $1 AND user_id = $2 AND active_account_id = $3`,
        [tx.tenant.app_id, tx.tenant.user_id, accountID],
      )
      yield* PgScope.execute(
        tx,
        `DELETE FROM ${PgScope.table(tx, "account")}
         WHERE app_id = $1 AND user_id = $2 AND id = $3`,
        [tx.tenant.app_id, tx.tenant.user_id, accountID],
      )
    }),
  )

export const use = (scope: PgScope.Scope, accountID: string, orgID: string | null) => state(scope, accountID, orgID)

export const getRow = (scope: PgScope.Scope, accountID: string) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `SELECT ${ACCOUNT_COLUMNS} FROM ${PgScope.table(scope, "account")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, accountID],
  ).pipe(Effect.map((row) => (row ? normalizeAccount(row) : undefined)))

export const persistToken = (
  scope: PgScope.Scope,
  input: { accountID: string; accessToken: string; refreshToken: string; expiry: number | null },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "account")}
     SET access_token = $4, refresh_token = $5, token_expiry = $6, time_updated = $7
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.accountID,
      input.accessToken,
      input.refreshToken,
      input.expiry,
      Date.now(),
    ],
  )

export const persistAccount = (
  scope: PgScope.Scope,
  input: {
    id: string
    email: string
    url: string
    accessToken: string
    refreshToken: string
    expiry: number
    orgID: string | null
  },
) =>
  PgScope.transactionGenerator(
    scope,
    Effect.gen(function* () {
      const tx = yield* PgScope.childScope(scope)
      const now = Date.now()
      yield* PgScope.execute(
        tx,
        `INSERT INTO ${PgScope.table(tx, "account")}
           (app_id, user_id, id, email, url, access_token, refresh_token, token_expiry, time_created, time_updated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
         ON CONFLICT (app_id, user_id, id) DO UPDATE SET
           email = EXCLUDED.email,
           url = EXCLUDED.url,
           access_token = EXCLUDED.access_token,
           refresh_token = EXCLUDED.refresh_token,
           token_expiry = EXCLUDED.token_expiry,
           time_updated = EXCLUDED.time_updated`,
        [
          tx.tenant.app_id,
          tx.tenant.user_id,
          input.id,
          input.email,
          input.url,
          input.accessToken,
          input.refreshToken,
          input.expiry,
          now,
        ],
      )
      yield* state(tx, input.id, input.orgID)
    }),
  )
