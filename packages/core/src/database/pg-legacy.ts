export * as PgLegacy from "./pg-legacy"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"
import { PgSession } from "./pg-session"
import { PgTenant } from "./pg-tenant"

type Row = Record<string, unknown>

const JSON_KEYS = new Set([
  "data",
  "summary_diffs",
  "metadata",
  "revert",
  "permission",
  "model",
  "snapshot",
  "prompt",
])

const normalize = (row: Row) => {
  const value: Row = { ...row }
  for (const key of Object.keys(value)) {
    if (JSON_KEYS.has(key)) value[key] = PgScope.parseJson(value[key])
  }
  if (value.metadata !== null && value.metadata !== undefined) {
    value.metadata = PgTenant.sanitizeMetadata(value.metadata as Record<string, unknown>)
  }
  return value
}

export const listByProject = (
  scope: PgScope.Scope,
  input: {
    readonly projectID: string
    readonly workspaceID?: string
    readonly path?: string
    readonly directory?: string
    readonly scope?: string
    readonly roots?: boolean
    readonly start?: number
    readonly search?: string
    readonly limit?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo]
    const where = ["app_id = $1", "user_id = $2", "time_created >= $3", "time_created < $4"]
    const add = (value: unknown) => {
      params.push(value)
      return `$${params.length}`
    }
    where.push(`project_id = ${add(input.projectID)}`)
    if (input.workspaceID) where.push(`workspace_id = ${add(input.workspaceID)}`)
    if (input.path !== undefined) {
      if (input.path) {
        const exact = add(input.path)
        const prefix = add(`${input.path}/%`)
        if (input.directory) {
          const directory = add(input.directory)
          where.push(
            `(path = ${exact} OR path LIKE ${prefix} OR (path IS NULL AND directory = ${directory}))`,
          )
        } else {
          where.push(`(path = ${exact} OR path LIKE ${prefix})`)
        }
      }
    } else if (input.scope !== "project" && input.directory) {
      where.push(`directory = ${add(input.directory)}`)
    }
    if (input.roots) where.push("parent_id IS NULL")
    if (input.start !== undefined) where.push(`time_updated >= ${add(input.start)}`)
    if (input.search) where.push(`title LIKE ${add(`%${input.search}%`)}`)
    const limit = add(input.limit ?? 100)
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_updated DESC, id DESC
       LIMIT ${limit}`,
      params,
    )
    return rows.map(normalize)
  })

export const listGlobal = (
  scope: PgScope.Scope,
  input: {
    readonly directory?: string
    readonly roots?: boolean
    readonly start?: number
    readonly cursor?: number
    readonly search?: string
    readonly archived?: boolean
    readonly limit?: number
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo]
    const where = ["app_id = $1", "user_id = $2", "time_created >= $3", "time_created < $4"]
    const add = (value: unknown) => {
      params.push(value)
      return `$${params.length}`
    }
    if (input.directory) where.push(`directory = ${add(input.directory)}`)
    if (input.roots) where.push("parent_id IS NULL")
    if (input.start !== undefined) where.push(`time_updated >= ${add(input.start)}`)
    if (input.cursor !== undefined) where.push(`time_updated < ${add(input.cursor)}`)
    if (input.search) where.push(`title LIKE ${add(`%${input.search}%`)}`)
    if (!input.archived) where.push("time_archived IS NULL")
    const limit = add(input.limit ?? 100)
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_updated DESC, id DESC
       LIMIT ${limit}`,
      params,
    )
    return rows.map(normalize)
  })

export const projectsByIDs = (scope: PgScope.Scope, ids: ReadonlyArray<string>) => {
  if (ids.length === 0) return Effect.succeed([])
  return PgScope.rows<{ id: string; name: string | null; worktree: string }>(
    scope,
    `SELECT id, name, worktree FROM ${PgScope.table(scope, "project")}
     WHERE app_id = $1 AND user_id = $2 AND id = ANY($3::text[])`,
    [scope.tenant.app_id, scope.tenant.user_id, [...ids]],
  )
}

export const allSessions = (scope: PgScope.Scope, input: { readonly start?: number } = {}) =>
  Effect.gen(function* () {
    const params: unknown[] = [scope.tenant.app_id, scope.tenant.user_id, scope.window.timeFrom, scope.window.timeTo]
    const where = ["app_id = $1", "user_id = $2", "time_created >= $3", "time_created < $4"]
    if (input.start !== undefined) {
      params.push(input.start)
      where.push(`time_updated >= $${params.length}`)
    }
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "session")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_created ASC`,
      params,
    )
    return rows.map(normalize)
  })

export const children = (scope: PgScope.Scope, parentID: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session")}
     WHERE app_id = $1 AND user_id = $2 AND parent_id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, parentID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const getPart = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly messageID?: string; readonly partID: string },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.partID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ]
    const where = ["app_id = $1", "user_id = $2", "session_id = $3", "id = $4", "time_created >= $5", "time_created < $6"]
    if (input.messageID !== undefined) {
      params.push(input.messageID)
      where.push(`message_id = $${params.length}`)
    }
    const row = yield* PgScope.one<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "part")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_created DESC LIMIT 1`,
      params,
    )
    return row ? normalize(row) : undefined
  })

export const parts = (scope: PgScope.Scope, messageID: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "part")}
     WHERE app_id = $1 AND user_id = $2 AND message_id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY id ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, messageID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const partsByMessageIDs = (scope: PgScope.Scope, messageIDs: ReadonlyArray<string>) => {
  if (messageIDs.length === 0) return Effect.succeed([])
  return PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "part")}
     WHERE app_id = $1 AND user_id = $2 AND message_id = ANY($3::text[])
       AND time_created >= $4 AND time_created < $5
     ORDER BY message_id ASC, id ASC`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      [...messageIDs],
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((rows) => rows.map(normalize)))
}

export const sessionExists = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ id: string }>(
    scope,
    `SELECT id FROM ${PgScope.table(scope, "session")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3
       AND time_created >= $4 AND time_created < $5
     LIMIT 1`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((row) => row !== undefined))

export const pageMessages = (
  scope: PgScope.Scope,
  input: {
    readonly sessionID: string
    readonly limit: number
    readonly before?: { readonly time: number; readonly id: string }
  },
) =>
  Effect.gen(function* () {
    const params: unknown[] = [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ]
    const where = ["app_id = $1", "user_id = $2", "session_id = $3", "time_created >= $4", "time_created < $5"]
    if (input.before) {
      params.push(input.before.time)
      const time = `$${params.length}`
      params.push(input.before.id)
      const id = `$${params.length}`
      where.push(`(time_created < ${time} OR (time_created = ${time} AND id < ${id}))`)
    }
    params.push(input.limit + 1)
    const limit = `$${params.length}`
    const rows = yield* PgScope.rows<Row>(
      scope,
      `SELECT * FROM ${PgScope.table(scope, "message")}
       WHERE ${where.join(" AND ")}
       ORDER BY time_created DESC, id DESC
       LIMIT ${limit}`,
      params,
    )
    return rows.map(normalize)
  })

export const rangeMessages = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly limit?: number; readonly offset?: number },
) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created ASC, id ASC
     LIMIT $6 OFFSET $7`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      scope.window.timeFrom,
      scope.window.timeTo,
      input.limit ?? 100,
      input.offset ?? 0,
    ],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const getMessage = (
  scope: PgScope.Scope,
  input: { readonly sessionID: string; readonly messageID: string },
) =>
  PgScope.one<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND id = $4
       AND time_created >= $5 AND time_created < $6
     ORDER BY time_created DESC LIMIT 1`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.sessionID,
      input.messageID,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const countMessages = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.one<{ n: number }>(
    scope,
    `SELECT count(*)::bigint AS n FROM ${PgScope.table(scope, "message")}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3
       AND time_created >= $4 AND time_created < $5`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((row) => Number(row?.n ?? 0)))

export const upsertSessionRow = (scope: PgScope.Scope, row: Row) =>
  Effect.gen(function* () {
    const timeCreated = PgScope.writeTime(row.time_created ?? Date.now(), "session.time_created")
    const timeUpdated =
      row.time_updated === undefined
        ? timeCreated
        : PgScope.writeTime(row.time_updated, "session.time_updated")
    const updated = yield* PgScope.one<{ id: string }>(
      scope,
      `UPDATE ${PgScope.table(scope, "session")}
       SET project_id = $4, directory = $5, path = $6
       WHERE app_id = $1 AND user_id = $2 AND id = $3
         AND time_created >= $7 AND time_created < $8
       RETURNING id`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        row.id,
        row.project_id,
        row.directory,
        row.path ?? null,
        scope.window.timeFrom,
        scope.window.timeTo,
      ],
    )
    if (updated) return
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "session")} (
         app_id, user_id, id, project_id, workspace_id, parent_id, slug, directory, path, title, version, share_url,
         summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost, tokens_input,
         tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, permission,
         prompt_profile, agent, model, time_created, time_updated, time_compacting, time_archived
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb, $18,
         $19, $20, $21, $22, $23, $24::jsonb, $25::jsonb, $26, $27, $28::jsonb, $29, $30, $31, $32
       )`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        row.id,
        row.project_id,
        row.workspace_id ?? null,
        row.parent_id ?? null,
        row.slug,
        row.directory,
        row.path ?? null,
        row.title,
        row.version,
        row.share_url ?? null,
        row.summary_additions ?? null,
        row.summary_deletions ?? null,
        row.summary_files ?? null,
        row.summary_diffs === undefined ? null : PgScope.json(row.summary_diffs),
        row.metadata === undefined
          ? null
          : PgScope.json(PgTenant.sanitizeMetadata(row.metadata as Record<string, unknown>)),
        row.cost ?? 0,
        row.tokens_input ?? 0,
        row.tokens_output ?? 0,
        row.tokens_reasoning ?? 0,
        row.tokens_cache_read ?? 0,
        row.tokens_cache_write ?? 0,
        row.revert === undefined ? null : PgScope.json(row.revert),
        row.permission === undefined ? null : PgScope.json(row.permission),
        row.prompt_profile ?? null,
        row.agent ?? null,
        row.model === undefined ? null : PgScope.json(row.model),
        timeCreated,
        timeUpdated,
        row.time_compacting ?? null,
        row.time_archived ?? null,
      ],
    )
  })

const sessionTime = (scope: PgScope.Scope, sessionID: string) => PgSession.sessionTimeCreated(scope, sessionID)

export const insertLegacyMessage = (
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
    const time = yield* sessionTime(scope, input.sessionID)
    yield* PgScope.execute(
      scope,
      `INSERT INTO ${PgScope.table(scope, "message")}
         (app_id, user_id, id, session_id, session_time_created, time_created, time_updated, data)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7::jsonb)
       ON CONFLICT (app_id, user_id, id, time_created) DO NOTHING`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.sessionID,
        time,
        timeCreated,
        PgScope.json(input.data),
      ],
    )
  })

export const insertLegacyPart = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly messageID: string
    readonly sessionID: string
    readonly timeCreated?: number
    readonly data: unknown
  },
) =>
  Effect.gen(function* () {
    const time = PgScope.writeTime(input.timeCreated ?? Date.now(), "part.time_created")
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
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8::jsonb)
       ON CONFLICT (app_id, user_id, id, time_created) DO NOTHING`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.id,
        input.messageID,
        message.time_created,
        input.sessionID,
        time,
        PgScope.json(input.data),
      ],
    )
  })


export const sessionsByWorkspace = (scope: PgScope.Scope, workspaceID: string) =>
  PgScope.rows<Row>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "session")}
     WHERE app_id = $1 AND user_id = $2 AND workspace_id = $3
       AND time_created >= $4 AND time_created < $5
     ORDER BY time_created ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, workspaceID, scope.window.timeFrom, scope.window.timeTo],
  ).pipe(Effect.map((rows) => rows.map(normalize)))
