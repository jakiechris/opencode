export * as PgSession from "./pg-session"

import { Effect } from "effect"
import type { Database } from "./database"
import { PgScope } from "./pg-scope"
import { PgTenant } from "./pg-tenant"

export type Row = Record<string, unknown> & {
  readonly app_id: string
  readonly user_id: string
}

const SESSION_JSON = ["summary_diffs", "metadata", "revert", "permission", "model"]
const SESSION_COLUMNS = new Set([
  "project_id",
  "workspace_id",
  "parent_id",
  "slug",
  "directory",
  "path",
  "title",
  "version",
  "summary_additions",
  "summary_deletions",
  "summary_files",
  "summary_diffs",
  "metadata",
  "cost",
  "tokens_input",
  "tokens_output",
  "tokens_reasoning",
  "tokens_cache_read",
  "tokens_cache_write",
  "revert",
  "permission",
  "prompt_profile",
  "agent",
  "model",
  "time_updated",
  "time_compacting",
  "time_archived",
])

export const sessionTimeCreated = (scope: PgScope.Scope, sessionID: string, range = scope.window) =>
  PgScope.one<{ time_created: number }>(
    scope,
    `SELECT time_created FROM ${PgScope.table(scope, "session")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created DESC LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, range.timeFrom, range.timeTo],
  ).pipe(
    Effect.flatMap((row) =>
      row ? Effect.succeed(row.time_created) : Effect.die(new Error(`Session not found: ${sessionID}`)),
    ),
  )

export const getSession = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created DESC LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((row) => (row ? normalizeSession(row) : undefined)))

export const listSessions = (
  scope: PgScope.Scope,
  input: {
    readonly directory?: string
    readonly workspaceID?: string
    readonly project?: string
    readonly search?: string
    readonly order: "asc" | "desc"
    readonly anchor?: { readonly time: number; readonly id: string }
    readonly limit?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo]
    const where = [
      "app_id = $1",
      "user_id = $2",
      "time_created >= $3",
      "time_created < $4",
    ]
    const add = (value: unknown) => {
      params.push(value)
      return `$${params.length}`
    }
    if (input.directory !== undefined) where.push(`directory = ${add(input.directory)}`)
    if (input.workspaceID !== undefined) where.push(`workspace_id = ${add(input.workspaceID)}`)
    if (input.project !== undefined) where.push(`project_id = ${add(input.project)}`)
    if (input.search !== undefined) where.push(`title LIKE ${add(`%${input.search}%`)}`)
    if (input.anchor) {
      const time = add(input.anchor.time)
      const id = add(input.anchor.id)
      where.push(
        input.order === "asc"
          ? `(time_created > ${time} OR (time_created = ${time} AND id > ${id}))`
          : `(time_created < ${time} OR (time_created = ${time} AND id < ${id}))`,
      )
    }
    const dir = input.order === "asc" ? "ASC" : "DESC"
    const limit = input.limit === undefined ? "" : ` LIMIT ${add(input.limit)}`
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_created ${dir}, id ${dir}${limit}`,
      params,
    )
    return rows.map(normalizeSession)
  })

export const insertSession = (scope: PgScope.Scope, row: Record<string, unknown>) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(row.time_created ?? Date.now(), "session.time_created")
    const timeUpdated =
      row.time_updated === undefined
        ? timeCreated
        : PgScope.writeTime(row.time_updated, "session.time_updated")
    const normalized: Record<string, unknown> = {
      ...row,
      ...(row.metadata === undefined
        ? {}
        : { metadata: PgTenant.sanitizeMetadata(row.metadata as Record<string, unknown>) }),
      time_created: timeCreated,
      time_updated: timeUpdated,
    }
    const columns = Object.keys(normalized).filter((key) => key !== "app_id" && key !== "user_id")
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id]
    columns.forEach((column) => {
      params.push(sessionValue(column, normalized[column]))
    })
    const allColumns = ["app_id", "user_id", ...columns]
    const placeholders = ["$1", "$2", ...columns.map((_, index) => `$${index + 3}`)]
    const inserted = yield* PgScope.one<{ id: string }>(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session")} (${allColumns.map(quote).join(", ")})
       VALUES (${placeholders.join(", ")})
       ON CONFLICT (app_id, user_id, id, time_created) DO NOTHING
       RETURNING id`,
      [...params],
    )
    return inserted
  })

export const updateSession = (
  scope: PgScope.Scope,
  sessionID: string,
  changes: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const entries = Object.entries(changes).filter(([key]) => SESSION_COLUMNS.has(key))
    if (entries.length === 0) return
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, sessionID]
    const sets = entries.map(([key, value]) => {
      const normalized =
        key === "metadata" && value !== null && value !== undefined
          ? PgTenant.sanitizeMetadata(value as Record<string, unknown>)
          : value
      params.push(sessionValue(key, normalized))
      return `${quote(key)} = $${params.length}`
    })
    params.push(scope.window.timeFrom, scope.window.timeTo)
    yield* PgScope.execute(
      scope,
      `UPDATE ${PgScope.table(scope, "session")} SET ${sets.join(", ")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3
         AND time_created >= $${params.length - 1} AND time_created < $${params.length}`,
      params,
    )
  })

export const applyUsage = (
  scope: PgScope.Scope,
  sessionID: string,
  value: {
    readonly cost: number
    readonly tokens: {
      readonly input: number
      readonly output: number
      readonly reasoning: number
      readonly cache: { readonly read: number; readonly write: number }
    }
  },
  sign = 1,
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "session")} SET
       cost = cost + $4,
       tokens_input = tokens_input + $5,
       tokens_output = tokens_output + $6,
       tokens_reasoning = tokens_reasoning + $7,
       tokens_cache_read = tokens_cache_read + $8,
       tokens_cache_write = tokens_cache_write + $9
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND time_created >= $10 AND time_created < $11`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      sessionID,
      value.cost * sign,
      value.tokens.input * sign,
      value.tokens.output * sign,
      value.tokens.reasoning * sign,
      value.tokens.cache.read * sign,
      value.tokens.cache.write * sign,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )

export const deleteSession = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.execute(
    scope,
    `WITH target AS (
       SELECT time_created FROM ${PgScope.table(scope, "session")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3
         AND time_created >= $4 AND time_created < $5
     ),
     deleted_parts AS (
       DELETE FROM ${PgScope.table(scope, "part")} p
       USING ${PgScope.table(scope, "message")} m, target
       WHERE p.app_id = $1 AND p.user_id = $2 AND p.session_id = $3
         AND m.app_id = p.app_id AND m.user_id = p.user_id
         AND m.id = p.message_id AND m.time_created = p.message_time_created
         AND m.session_id = $3 AND m.session_time_created = target.time_created
       RETURNING 1
     ),
     deleted_messages AS (
       DELETE FROM ${PgScope.table(scope, "message")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_session_messages AS (
       DELETE FROM ${PgScope.table(scope, "session_message")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_session_inputs AS (
       DELETE FROM ${PgScope.table(scope, "session_input")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_context_epochs AS (
       DELETE FROM ${PgScope.table(scope, "session_context_epoch")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_todos AS (
       DELETE FROM ${PgScope.table(scope, "todo")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_execution_leases AS (
       DELETE FROM ${PgScope.table(scope, "ns_session_execution_lease")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_permission_requests AS (
       DELETE FROM ${PgScope.table(scope, "ns_permission_request")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_questions AS (
       DELETE FROM ${PgScope.table(scope, "ns_session_question")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_permission_grants AS (
       DELETE FROM ${PgScope.table(scope, "ns_session_permission_grant")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_tool_runs AS (
       DELETE FROM ${PgScope.table(scope, "ns_session_tool_run")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
         AND session_time_created IN (SELECT time_created FROM target)
       RETURNING 1
     ),
     deleted_session AS (
       DELETE FROM ${PgScope.table(scope, "session")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3
         AND time_created >= $4 AND time_created < $5
       RETURNING 1
     )
     SELECT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo],
  )

export const upsertMessage = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly timeCreated: number
    readonly data: unknown
  },
) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(input.timeCreated, "message.time_created")
    const sessionTime = yield* sessionTimeCreated(scope, input.sessionID)
    const updated = yield* PgScope.one<{ id: string }>(
      scope,
      `UPDATE ${PgScope.table(scope, "message")}
       SET data = $5
       WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
         AND time_created >= $6 AND time_created < $7
       RETURNING id`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        PgScope.json(input.data),
        scope.window.timeFrom,
        scope.window.timeTo,
      ],
    )
    if (updated) return
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "message")}
         (app_id, user_id, id, session_id, session_time_created, time_created, time_updated, data)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
       ON CONFLICT (app_id, user_id, id, time_created)
       DO UPDATE SET data = EXCLUDED.data`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        sessionTime,
        timeCreated,
        PgScope.json(input.data),
      ],
    )
  })

export const deleteMessage = (
  scope: PgScope.Scope,
  input: { readonly id: string; readonly sessionID: string },
) =>
  PgScope.execute(
    scope,
    `WITH target AS (
       SELECT id, time_created FROM ${PgScope.table(scope, "message")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
         AND time_created >= $5 AND time_created < $6
     ),
     deleted_parts AS (
       DELETE FROM ${PgScope.table(scope, "part")} p
       USING target
       WHERE p.app_id = $1 AND p.user_id = $2
         AND p.message_id = target.id AND p.message_time_created = target.time_created
       RETURNING 1
     ),
     deleted_message AS (
       DELETE FROM ${PgScope.table(scope, "message")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
         AND time_created >= $5 AND time_created < $6
       RETURNING 1
     )
     SELECT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )

export const partsByMessage = (
  scope: PgScope.Scope,
  input: { readonly messageID: string; readonly sessionID: string },
) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "part")}
     WHERE app_id = $1 AND user_id = $2 AND message_id = $3 AND session_id = $4
       AND time_created >= $5 AND time_created < $6`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.messageID,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((rows) => rows.map(normalizeRow)))

export const getPart = (scope: PgScope.Scope, input: { readonly id: string; readonly sessionID: string }) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "part")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
       AND time_created >= $5 AND time_created < $6
     ORDER BY time_created DESC LIMIT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const upsertPart = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly messageID: string
    readonly sessionID: string
    readonly timeCreated: number
    readonly data: unknown
  },
) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(input.timeCreated, "part.time_created")
    const updated = yield* PgScope.one<{ id: string }>(
      scope,
      `UPDATE ${PgScope.table(scope, "part")}
       SET data = $5
       WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
         AND time_created >= $6 AND time_created < $7
       RETURNING id`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        PgScope.json(input.data),
        scope.window.timeFrom,
        scope.window.timeTo,
      ],
    )
    if (updated) return
    const message = yield* PgScope.one<{ time_created: number }>(
      scope,
      `SELECT time_created FROM ${PgScope.table(scope, "message")}
       WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
         AND time_created >= $5 AND time_created < $6
       ORDER BY time_created DESC LIMIT 1`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.messageID,
        input.sessionID,
        scope.window.timeFrom,
        scope.window.timeTo,
      ],
    )
    if (!message) return yield* Effect.die(new Error(`Message not found: ${input.messageID}`))
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "part")}
         (app_id, user_id, id, message_id, message_time_created, session_id, time_created, time_updated, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
       ON CONFLICT (app_id, user_id, id, time_created)
       DO UPDATE SET data = EXCLUDED.data`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.messageID,
        message.time_created,
        input.sessionID,
        timeCreated,
        PgScope.json(input.data),
      ],
    )
  })

export const deletePart = (scope: PgScope.Scope, input: { readonly id: string; readonly sessionID: string }) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "part")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
       AND time_created >= $5 AND time_created < $6`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )

export const getSessionMessage = (
  scope: PgScope.Scope,
  input: { readonly id: string; readonly sessionID?: string },
) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       ${input.sessionID === undefined ? "" : "AND session_id = $6"}
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created DESC LIMIT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      scope.window.timeFrom,
      scope.window.timeTo,
      input.sessionID,
    ].filter((value) => value !== undefined),
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const listSessionMessages = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly order: "asc" | "desc"
    readonly boundary?: { readonly seq: number; readonly mode: "gt" | "lt" }
    readonly limit?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, input.sessionID, scope.window.timeFrom, scope.window.timeTo]
    const where = [
      "app_id = $1",
      "user_id = $2",
      "session_id = $3",
      "time_created >= $4",
      "time_created < $5",
    ]
    if (input.boundary) {
      params.push(input.boundary.seq)
      where.push(`seq ${input.boundary.mode === "gt" ? ">" : "<"} $${params.length}`)
    }
    const dir = input.order === "asc" ? "ASC" : "DESC"
    const limit = input.limit === undefined ? "" : ` LIMIT ${(params.push(input.limit), `$${params.length}`)}`
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session_message")}
       WHERE ${where.join(" AND ")}
       ORDER BY seq ${dir}${limit}`,
      params,
    )
    return rows.map(normalizeRow)
  })

export const getLatestSessionMessage = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly type: string },
) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND type = $4
       AND time_created >= $5 AND time_created < $6
     ORDER BY seq DESC LIMIT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.type,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const listSessionMessagesByType = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly type: string },
) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND type = $4
       AND time_created >= $5 AND time_created < $6
     ORDER BY seq DESC`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.type,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((rows) => rows.map(normalizeRow)))

export const insertSessionMessage = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly type: string
    readonly seq: number
    readonly timeCreated: number
    readonly data: unknown
  },
) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(input.timeCreated, "session_message.time_created")
    const sessionTime = yield* sessionTimeCreated(scope, input.sessionID)
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session_message")}
         (app_id, user_id, id, session_id, session_time_created, type, seq, time_created, time_updated, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9)
       ON CONFLICT (app_id, user_id, id, time_created) DO UPDATE SET
         type = EXCLUDED.type, seq = EXCLUDED.seq, data = EXCLUDED.data`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        sessionTime,
        input.type,
        input.seq,
        timeCreated,
        PgScope.json(input.data),
      ],
    )
  })

export const updateSessionMessage = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly type: string
    readonly timeCreated: number
    readonly data: unknown
  },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "session_message")}
     SET type = $5, time_created = $6, time_updated = $6, data = $7
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $4
       AND time_created >= $8 AND time_created < $9`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      input.type,
      PgScope.writeTime(input.timeCreated, "session_message.time_created"),
      PgScope.json(input.data),
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )

export const deleteSessionMessagesAfter = (scope: PgScope.Scope, sessionID: string, seq: number) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND seq > $4
       AND time_created >= $5 AND time_created < $6`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      sessionID,
      seq,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )

export const sessionMessageSeq = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly id: string },
) =>
  PgScope.one<{ seq: number }>(
    scope,
    `SELECT seq FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND id = $4
       AND time_created >= $5 AND time_created < $6
     LIMIT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.id,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((row) => row?.seq))

export const sessionInputFind = (scope: PgScope.Scope, id: string) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session_input")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const sessionInputInsert = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly prompt: unknown
    readonly delivery: string
    readonly admittedSeq: number
    readonly promotedSeq?: number | null
    readonly timeCreated: number
  },
) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(input.timeCreated, "session_input.time_created")
    const sessionTime = yield* sessionTimeCreated(scope, input.sessionID)
    return yield* PgScope.one<{ id: string }>(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session_input")}
         (app_id, user_id, id, session_id, session_time_created, prompt, delivery, admitted_seq, promoted_seq, time_created)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (app_id, user_id, id) DO NOTHING
       RETURNING id`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        sessionTime,
        PgScope.json(input.prompt),
        input.delivery,
        input.admittedSeq,
        input.promotedSeq ?? null,
        timeCreated,
      ],
    )
  })

export const sessionInputPrompt = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly sessionID: string
    readonly promotedSeq: number
  },
) =>
  PgScope.one<Row>(
    scope,
    `UPDATE ${PgScope.table(scope, "session_input")}
     SET promoted_seq = $4
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND session_id = $5 AND promoted_seq IS NULL
     RETURNING *`,
    [scope.tenant.app_id, scope.tenant.user_id, input.id, input.promotedSeq, input.sessionID],
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const sessionInputPending = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly delivery: string
    readonly cutoff?: number
    readonly limit?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, input.sessionID, input.delivery]
    const where = [
      "app_id = $1",
      "user_id = $2",
      "session_id = $3",
      "promoted_seq IS NULL",
      "delivery = $4",
    ]
    if (input.cutoff !== undefined) {
      params.push(input.cutoff)
      where.push(`admitted_seq <= $${params.length}`)
    }
    const limit = input.limit === undefined ? "" : ` LIMIT ${(params.push(input.limit), `$${params.length}`)}`
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session_input")}
       WHERE ${where.join(" AND ")}
       ORDER BY admitted_seq ASC${limit}`,
      params,
    )
    return rows.map(normalizeRow)
  })

export const sessionInputDeleteAfter = (scope: PgScope.Scope, sessionID: string, seq: number) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "session_input")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND (admitted_seq > $4 OR promoted_seq > $4)`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, seq],
  )

export const contextEpochGet = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session_context_epoch")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((row) => (row ? normalizeRow(row) : undefined)))

export const contextEpochInsert = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly baseline: string
    readonly snapshot: unknown
    readonly baselineSeq: number
  },
) =>
  Effect.gen(function* () {
    const sessionTime = yield* sessionTimeCreated(scope, input.sessionID)
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session_context_epoch")}
         (app_id, user_id, session_id, session_time_created, baseline, snapshot, baseline_seq)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (app_id, user_id, session_id) DO UPDATE SET
         baseline = EXCLUDED.baseline, snapshot = EXCLUDED.snapshot, baseline_seq = EXCLUDED.baseline_seq`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.sessionID,
        sessionTime,
        input.baseline,
        PgScope.json(input.snapshot),
        input.baselineSeq,
      ],
    )
  })

export const contextEpochUpdate = (
  scope: PgScope.Scope,
  sessionID: string,
  input: { readonly snapshot: unknown; readonly baseline?: string; readonly baselineSeq?: number },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, sessionID]
    const sets: string[] = []
    const add = (column: string, value: unknown, json = false) => {
      params.push(value)
      sets.push(`${quote(column)} = $${params.length}${json ? "" : ""}`)
    }
    add("snapshot", PgScope.json(input.snapshot), true)
    if (input.baseline !== undefined) add("baseline", input.baseline)
    if (input.baselineSeq !== undefined) add("baseline_seq", input.baselineSeq)
    const row = yield* PgScope.one<{ session_id: string }>(
      scope,
      `UPDATE ${PgScope.table(scope, "session_context_epoch")}
       SET ${sets.join(", ")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       RETURNING session_id`,
      params,
    )
    if (!row) return yield* Effect.die(new Error("Context Epoch not found"))
  })

export const contextEpochReset = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "session_context_epoch")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  )

export const listTodos = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "todo")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
     ORDER BY position ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((rows) => rows.map(normalizeRow)))

export const replaceTodos = (
  scope: PgScope.Scope,
  sessionID: string,
  todos: ReadonlyArray<{
    readonly content: string
    readonly status: string
    readonly priority: string
    readonly position: number
  }>,
) =>
  Effect.gen(function* () {
    const sessionTime = yield* sessionTimeCreated(scope, sessionID)
    yield* PgScope.execute(
      scope,
      `DELETE FROM ${PgScope.table(scope, "todo")}
       WHERE app_id = $1 AND user_id = $2 AND session_id = $3`,
      [scope.tenant.app_id, scope.tenant.user_id, sessionID],
    )
    for (const todo of todos) {
      yield* PgScope.execute(
        scope,
        `INSERT INTO ${PgScope.table(scope, "todo")}
           (app_id, user_id, session_id, session_time_created, content, status, priority, position, time_created, time_updated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        [
          scope.tenant.app_id,
          scope.tenant.user_id,
          sessionID,
          sessionTime,
          todo.content,
          todo.status,
          todo.priority,
          todo.position,
          Date.now(),
        ],
      )
    }
  })

export const latestCompaction = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ seq: number }>(
    scope,
    `SELECT seq FROM ${PgScope.table(scope, "session_message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND type = 'compaction'
       AND time_created >= $4 AND time_created < $5
     ORDER BY seq DESC LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo],
  )

export const historyRows = (
  scope: PgScope.Scope,
  sessionID: string,
  input: {
    readonly compaction?: { readonly seq: number }
    readonly baselineSeq?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo]
    const where = ["app_id = $1", "user_id = $2", "session_id = $3", "time_created >= $4", "time_created < $5"]
    const add = (value: unknown) => {
      params.push(value)
      return `$${params.length}`
    }
    if (input.baselineSeq !== undefined) {
      const baseline = add(input.baselineSeq)
      where.push(`(type <> 'system' OR seq > ${baseline})`)
      if (input.compaction) {
        const start = add(input.compaction.seq)
        where.push(`(seq >= ${start} OR (type = 'system' AND seq > ${baseline}))`)
      }
    } else if (input.compaction) {
      const start = add(input.compaction.seq)
      where.push(`seq >= ${start}`)
    }
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session_message")}
       WHERE ${where.join(" AND ")}
       ORDER BY seq ASC`,
      params,
    )
    return rows.map(normalizeRow)
  })

function normalizeSession(row: Row) {
  const value: Record<string, unknown> = { ...row }
  for (const key of SESSION_JSON) value[key] = PgScope.parseJson(value[key])
  if (value.metadata !== null && value.metadata !== undefined) {
    value.metadata = PgTenant.sanitizeMetadata(value.metadata as Record<string, unknown>)
  }
  return value as typeof row
}

function normalizeRow(row: Row) {
  const value: Record<string, unknown> = { ...row }
  for (const [key, item] of Object.entries(value)) {
    if (
      key === "data" ||
      key === "snapshot" ||
      key === "prompt" ||
      key === "revert" ||
      key === "model" ||
      key === "metadata"
    ) {
      value[key] = PgScope.parseJson(item)
    }
  }
  return value as typeof row
}

function sessionValue(column: string, value: unknown) {
  if (value === undefined) return null
  if (value !== null && SESSION_JSON.includes(column)) return PgScope.json(value)
  return value
}

function quote(value: string) {
  return `"${value.replaceAll('"', '""')}"`
}
