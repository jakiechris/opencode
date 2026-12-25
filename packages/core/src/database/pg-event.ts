export * as PgEvent from "./pg-event"

import { Effect } from "effect"
import type { Database } from "./database"
import { PgScope } from "./pg-scope"

export interface SequenceRow {
  readonly seq: number
  readonly ownerID: string | null
}

export interface EventRow {
  readonly id: string
  readonly aggregate_id: string
  readonly seq: number
  readonly type: string
  readonly data: unknown
  readonly time: number
}

export const lockAggregate = (scope: PgScope.Scope, aggregateID: string) =>
  PgScope.execute(
    scope,
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`${scope.tenant.app_id}:${scope.tenant.user_id}:${aggregateID}`],
  )

export const latestSequenceWith = (scope: PgScope.Scope, aggregateID: string) =>
  PgScope.one<{ seq: number }>(
    scope,
    `SELECT seq FROM ${PgScope.table(scope, "event_sequence")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID],
  ).pipe(Effect.map((row) => row?.seq ?? -1))

export const latestSequence = (database: Database.Interface, aggregateID: string) =>
  Effect.gen(function* () {
    const scope = yield* PgScope.accessWith(database)
    return yield* latestSequenceWith(scope, aggregateID)
  })

export const sequence = (scope: PgScope.Scope, aggregateID: string) =>
  PgScope.one<{ seq: number; owner_id: string | null }>(
    scope,
    `SELECT seq, owner_id FROM ${PgScope.table(scope, "event_sequence")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID],
  ).pipe(Effect.map((row) => (row ? { seq: row.seq, ownerID: row.owner_id } satisfies SequenceRow : undefined)))

export const upsertSequence = (
  scope: PgScope.Scope,
  aggregateID: string,
  seq: number,
  ownerID: string | null | undefined,
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "event_sequence")} AS existing
       (app_id, user_id, aggregate_id, seq, owner_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (app_id, user_id, aggregate_id)
     DO UPDATE SET seq = EXCLUDED.seq,
       owner_id = CASE
         WHEN EXCLUDED.owner_id IS NOT NULL AND existing.owner_id IS NULL THEN EXCLUDED.owner_id
         ELSE existing.owner_id
       END`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID, seq, ownerID ?? null],
  )

export const setOwner = (scope: PgScope.Scope, aggregateID: string, ownerID: string) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "event_sequence")}
     SET owner_id = $4
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID, ownerID],
  )

export const findEventByID = (scope: PgScope.Scope, id: string) =>
  PgScope.one<EventRow>(
    scope,
    `SELECT id, aggregate_id, seq, type, data, time
     FROM ${PgScope.table(scope, "event")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND time >= $4 AND time < $5
     LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, id, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const findEventBySequence = (scope: PgScope.Scope, aggregateID: string, seq: number) =>
  PgScope.one<EventRow>(
    scope,
    `SELECT id, aggregate_id, seq, type, data, time
     FROM ${PgScope.table(scope, "event")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3 AND seq = $4
       AND time >= $5 AND time < $6
     LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID, seq, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const insertEvent = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly aggregateID: string
    readonly seq: number
    readonly type: string
    readonly data: unknown
    readonly time: number
  },
) =>
  Effect.gen(function* () {
    const time = PgScope.writeTime(input.time, "event.time")
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "event")}
         (app_id, user_id, id, aggregate_id, seq, type, data, time)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.aggregateID,
        input.seq,
        input.type,
        PgScope.json(input.data),
        time,
      ],
    )
  })

export const readAfter = (scope: PgScope.Scope, aggregateID: string, after: number, range = scope.window) =>
  PgScope.rows<EventRow>(
    scope,
    `SELECT id, aggregate_id, seq, type, data, time
     FROM ${PgScope.table(scope, "event")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3 AND seq > $4
       AND time >= $5 AND time < $6
     ORDER BY seq ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID, after, range.timeFrom, range.timeTo],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

// Explicit low-frequency exception: aggregate removal deletes the event rows
// for that tenant and aggregate across partitions so sequence cleanup cannot
// leave orphaned historical events behind.
export const deleteAggregate = (scope: PgScope.Scope, aggregateID: string) =>
  Effect.gen(function* () {
    yield* PgScope.execute(
      scope,
      `DELETE FROM ${PgScope.table(scope, "event")}
       WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, aggregateID],
    )
    yield* PgScope.execute(
      scope,
      `DELETE FROM ${PgScope.table(scope, "event_sequence")}
       WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, aggregateID],
    )
  })

export interface LocatedEventRow extends EventRow {
  readonly directory: string
  readonly workspace_id: string | null
  readonly project_id: string
}

export const readAllAfter = (
  scope: PgScope.Scope,
  cursor: { readonly time: number; readonly aggregateID: string; readonly seq: number },
  limit = 500,
) =>
  PgScope.rows<LocatedEventRow>(
    scope,
    `SELECT e.id, e.aggregate_id, e.seq, e.type, e.data, e.time,
            s.directory, s.workspace_id, s.project_id
     FROM ${PgScope.table(scope, "event")} e
     JOIN ${PgScope.table(scope, "session")} s
       ON s.app_id = e.app_id AND s.user_id = e.user_id AND s.id = e.aggregate_id
     WHERE e.app_id = $1 AND e.user_id = $2
       AND e.time >= $3 AND e.time < $4
       AND (
         e.time > $5
         OR (e.time = $5 AND e.aggregate_id > $6)
         OR (e.time = $5 AND e.aggregate_id = $6 AND e.seq > $7)
       )
     ORDER BY e.time ASC, e.aggregate_id ASC, e.seq ASC
     LIMIT $8`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      scope.window.timeFrom,
      scope.window.timeTo,
      cursor.time,
      cursor.aggregateID,
      cursor.seq,
      limit,
    ],
  ).pipe(
    Effect.map((rows) =>
      rows.map((row) => ({
        ...normalize(row),
        directory: row.directory,
        workspace_id: row.workspace_id,
        project_id: row.project_id,
      })),
    ),
  )

function normalize(row: EventRow): EventRow {
  return { ...row, data: PgScope.parseJson(row.data) }
}

export const sequencesByAggregates = (scope: PgScope.Scope, ids: ReadonlyArray<string>) => {
  if (ids.length === 0) return Effect.succeed([] as Array<{ aggregate_id: string; seq: number }>)
  return PgScope.rows<{ aggregate_id: string; seq: number }>(
    scope,
    `SELECT aggregate_id, seq FROM ${PgScope.table(scope, "event_sequence")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = ANY($3::text[])`,
    [scope.tenant.app_id, scope.tenant.user_id, [...ids]],
  )
}

export const eventsByAggregate = (scope: PgScope.Scope, aggregateID: string) =>
  PgScope.rows<EventRow>(
    scope,
    `SELECT id, aggregate_id, seq, type, data, time
     FROM ${PgScope.table(scope, "event")}
     WHERE app_id = $1 AND user_id = $2 AND aggregate_id = $3
       AND time >= $4 AND time < $5
     ORDER BY seq ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, aggregateID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const history = (scope: PgScope.Scope, exclude: Record<string, number>) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo]
    const where = ["app_id = $1", "user_id = $2", "time >= $3", "time < $4"]
    const entries = Object.entries(exclude)
    if (entries.length > 0) {
      const clauses = entries.map(([id, seq]) => {
        params.push(id, seq)
        return `(aggregate_id = $${params.length - 1} AND seq <= $${params.length})`
      })
      where.push(`NOT (${clauses.join(" OR ")})`)
    }
    const rows = yield* PgScope.rows<EventRow>(
      scope,
      `SELECT id, aggregate_id, seq, type, data, time
       FROM ${PgScope.table(scope, "event")}
       WHERE ${where.join(" AND ")}
       ORDER BY seq ASC`,
      params,
    )
    return rows.map(normalize)
  })
