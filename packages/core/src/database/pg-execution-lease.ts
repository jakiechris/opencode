export * as PgExecutionLease from "./pg-execution-lease"

import { Context, Effect, Option } from "effect"
import { PgScope } from "./pg-scope"

const NOW = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

export interface Lease {
  readonly app_id: string
  readonly user_id: string
  readonly session_id: string
  readonly session_time_created: number
  readonly owner_id: string
  readonly lease_epoch: number
  readonly status: "idle" | "running" | "cancelling"
  readonly status_payload: unknown
  readonly lease_expires_at: number | null
  readonly active_turn_id: string | null
  readonly active_tool_call_id: string | null
  readonly cancel_requested_epoch: number | null
}

export class LeaseLostError extends Error {
  override name = "PgExecutionLease.LeaseLostError"
}

/** Active execution lease propagated through the drain call chain for transactional fencing. */
export class ActiveLeaseContext extends Context.Service<ActiveLeaseContext, Lease | undefined>()(
  "@opencode/v2/ActiveLeaseContext",
) {}

export const currentLease = Effect.serviceOption(ActiveLeaseContext).pipe(Effect.map(Option.getOrUndefined))

type Raw = {
  app_id: string
  user_id: string
  session_id: string
  session_time_created: number
  owner_id: string
  lease_epoch: number
  status: "idle" | "running" | "cancelling"
  status_payload: unknown
  lease_expires_at: number | null
  active_turn_id: string | null
  active_tool_call_id: string | null
  cancel_requested_epoch: number | null
}

const COLUMNS = `app_id, user_id, session_id, session_time_created, owner_id, lease_epoch,
  status, status_payload, lease_expires_at, active_turn_id, active_tool_call_id, cancel_requested_epoch`

const normalize = <T extends { status_payload: unknown }>(row: T): T => ({
  ...row,
  status_payload: PgScope.parseJson(row.status_payload),
})

export const get = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<Raw>(
    scope,
    `SELECT ${COLUMNS} FROM ${PgScope.table(scope, "ns_session_execution_lease")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const claim = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly sessionTimeCreated: number
    readonly ownerID: string
    readonly ttlMs: number
    readonly statusPayload?: unknown
  },
) =>
  PgScope.one<Raw>(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_session_execution_lease")} AS l
       (app_id, user_id, session_id, session_time_created, owner_id,
        lease_epoch, status, status_payload, lease_expires_at,
        heartbeat_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 1, 'running', $6, ${NOW} + $7, ${NOW}, ${NOW})
     ON CONFLICT (app_id, user_id, session_id) DO UPDATE
     SET owner_id = EXCLUDED.owner_id,
         lease_epoch = l.lease_epoch + 1,
         status = 'running',
         status_payload = EXCLUDED.status_payload,
         lease_expires_at = EXCLUDED.lease_expires_at,
         heartbeat_at = EXCLUDED.heartbeat_at,
         active_turn_id = NULL,
         active_tool_call_id = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE l.owner_id IS NULL
        OR l.lease_expires_at IS NULL
        OR l.lease_expires_at <= ${NOW}
     RETURNING ${COLUMNS}`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.sessionTimeCreated,
      input.ownerID,
      input.statusPayload === undefined ? null : PgScope.json(input.statusPayload),
      input.ttlMs,
    ],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const renew = (scope: PgScope.Scope, lease: Lease, ttlMs: number) =>
  PgScope.one<{ ok: boolean }>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
     SET heartbeat_at = ${NOW}, lease_expires_at = ${NOW} + $6, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id = $4 AND lease_epoch = $5
       AND status IN ('running', 'cancelling')
       AND lease_expires_at > ${NOW}
     RETURNING true AS ok`,
    [lease.app_id, lease.user_id, lease.session_id, lease.owner_id, lease.lease_epoch, ttlMs],
  ).pipe(Effect.map((row) => row?.ok === true))

export const hasPendingInput = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ pending: boolean }>(
    scope,
    `SELECT EXISTS (
       SELECT 1 FROM ${PgScope.table(scope, "session_input")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND promoted_seq IS NULL
     ) AS pending`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((row) => row?.pending === true))

export const release = (scope: PgScope.Scope, lease: Lease, ttlMs: number, force = false) =>
  Effect.gen(function* () {
    const pending = force ? false : yield* hasPendingInput(scope, lease.session_id)
    if (pending) {
      const renewed = yield* renew(scope, lease, ttlMs)
      return renewed ? "continue" as const : "lost" as const
    }
    const row = yield* PgScope.one<{ ok: boolean }>(
      scope,
      `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
       SET owner_id = NULL, status = 'idle', status_payload = NULL,
           lease_expires_at = NULL, active_turn_id = NULL,
           active_tool_call_id = NULL, updated_at = ${NOW}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND owner_id = $4 AND lease_epoch = $5
       RETURNING true AS ok`,
      [lease.app_id, lease.user_id, lease.session_id, lease.owner_id, lease.lease_epoch],
    )
    return row?.ok === true ? "released" as const : "lost" as const
  })

export const guard = (
  scope: PgScope.Scope,
  lease: Lease,
  ttlMs: number,
  input?: { readonly activeTurnID?: string | null; readonly activeToolCallID?: string | null },
) =>
  PgScope.one<{ ok: boolean }>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
     SET heartbeat_at = ${NOW},
         lease_expires_at = ${NOW} + $6,
         active_turn_id = COALESCE($7, active_turn_id),
         active_tool_call_id = CASE WHEN $8::boolean THEN $9 ELSE active_tool_call_id END,
         updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id = $4 AND lease_epoch = $5
       AND status IN ('running', 'cancelling')
       AND lease_expires_at > ${NOW}
     RETURNING true AS ok`,
    [
      lease.app_id,
      lease.user_id,
      lease.session_id,
      lease.owner_id,
      lease.lease_epoch,
      ttlMs,
      input?.activeTurnID ?? null,
      input?.activeToolCallID !== undefined,
      input?.activeToolCallID ?? null,
    ],
  ).pipe(Effect.map((row) => row?.ok === true))

/**
 * Guard a write transaction with the caller's active lease. When an execution
 * lease is present and owns the target session aggregate, verify ownership and
 * extend the lease inside the transaction; a stale or expired lease rolls the
 * whole transaction back with LeaseLostError.
 */
export const fence = (scope: PgScope.Scope, aggregateID: string, ttlMs = 15_000) =>
  Effect.gen(function* () {
    const lease = yield* currentLease
    if (!lease || lease.session_id !== aggregateID) return
    const ok = yield* guard(scope, lease, ttlMs)
    if (!ok) return yield* Effect.die(new LeaseLostError(`Lease lost for session ${aggregateID}`))
  })

export const checkCancel = (scope: PgScope.Scope, lease: Lease) =>
  PgScope.one<{ cancelled: boolean }>(
    scope,
    `SELECT (cancel_requested_epoch = lease_epoch) AS cancelled
     FROM ${PgScope.table(scope, "ns_session_execution_lease")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id = $4 AND lease_epoch = $5
       AND lease_expires_at > ${NOW}`,
    [lease.app_id, lease.user_id, lease.session_id, lease.owner_id, lease.lease_epoch],
  ).pipe(Effect.map((row) => row?.cancelled === true))

export const requestCancel = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ session_id: string; lease_epoch: number; owner_id: string }>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
     SET cancel_requested_at = ${NOW},
         cancel_requested_epoch = lease_epoch,
         status = CASE WHEN status = 'running' THEN 'cancelling' ELSE status END,
         updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id IS NOT NULL AND lease_expires_at > ${NOW}
     RETURNING session_id, lease_epoch, owner_id`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )

export const updateStatusPayload = (scope: PgScope.Scope, lease: Lease, payload: unknown, ttlMs: number) =>
  PgScope.one<{ ok: boolean }>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
     SET status_payload = $6,
         heartbeat_at = ${NOW},
         lease_expires_at = ${NOW} + $7,
         updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id = $4 AND lease_epoch = $5
       AND lease_expires_at > ${NOW}
     RETURNING true AS ok`,
    [
      lease.app_id,
      lease.user_id,
      lease.session_id,
      lease.owner_id,
      lease.lease_epoch,
      PgScope.json(payload),
      ttlMs,
    ],
  ).pipe(Effect.map((row) => row?.ok === true))


export const getActive = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ status_payload: unknown }>(
    scope,
    `SELECT status_payload FROM ${PgScope.table(scope, "ns_session_execution_lease")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id IS NOT NULL AND lease_expires_at > ${NOW}`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const setStatusByOwner = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly ownerID: string
    readonly payload: unknown
    readonly ttlMs: number
  },
) =>
  PgScope.one<{ ok: boolean }>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_execution_lease")}
     SET status_payload = $4,
         heartbeat_at = ${NOW},
         lease_expires_at = ${NOW} + $5,
         updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND owner_id = $6 AND lease_expires_at > ${NOW}
     RETURNING true AS ok`,
    [scope.tenant.app_id, scope.tenant.user_id, input.sessionID, PgScope.json(input.payload), input.ttlMs, input.ownerID],
  ).pipe(Effect.map((row) => row?.ok === true))

export const listActive = (scope: PgScope.Scope) =>
  PgScope.rows<Raw>(
    scope,
    `SELECT ${COLUMNS} FROM ${PgScope.table(scope, "ns_session_execution_lease")}
     WHERE app_id = $1 AND user_id = $2
       AND owner_id IS NOT NULL AND lease_expires_at > ${NOW}`,
    [scope.tenant.app_id, scope.tenant.user_id],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const dueCandidates = (scope: PgScope.Scope, limit = 100) =>
  PgScope.rows<{ session_id: string; session_time_created: number }>(
    scope,
    `SELECT session_id, session_time_created FROM (
       SELECT l.session_id, l.session_time_created, l.lease_expires_at
       FROM ${PgScope.table(scope, "ns_session_execution_lease")} l
       WHERE l.app_id = $1 AND l.user_id = $2
         AND l.owner_id IS NOT NULL
         AND (l.lease_expires_at IS NULL OR l.lease_expires_at <= ${NOW})
       UNION ALL
       SELECT si.session_id, si.session_time_created, 0
       FROM ${PgScope.table(scope, "session_input")} si
       LEFT JOIN ${PgScope.table(scope, "ns_session_execution_lease")} l
         ON l.app_id = si.app_id AND l.user_id = si.user_id AND l.session_id = si.session_id
       WHERE si.app_id = $1 AND si.user_id = $2
         AND si.promoted_seq IS NULL
         AND si.time_created >= $3 AND si.time_created < $4
         AND (l.session_id IS NULL OR l.owner_id IS NULL
              OR l.lease_expires_at IS NULL OR l.lease_expires_at <= ${NOW})
     ) candidates
     LIMIT $5`,
    [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo, limit],
  )
