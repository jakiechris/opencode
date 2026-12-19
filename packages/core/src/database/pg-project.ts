export * as PgProject from "./pg-project"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

export const insertProject = (scope: PgScope.Scope, input: {
  readonly id: string
  readonly worktree: string
  readonly vcs?: string
  readonly sandboxes?: readonly string[]
  readonly commands?: { readonly start?: string }
  readonly timeCreated?: number
}) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "project")}
       (app_id, user_id, id, worktree, vcs, sandboxes, commands, time_created, time_updated)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
     ON CONFLICT (app_id, user_id, id) DO NOTHING`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.worktree,
      input.vcs ?? null,
      PgScope.json(input.sandboxes ?? []),
      PgScope.json(input.commands ?? null),
      input.timeCreated ?? Date.now(),
      input.timeCreated ?? Date.now(),
    ],
  )

export const listDirectories = (scope: PgScope.Scope, projectID: string) =>
  PgScope.rows<{ directory: string; strategy: string | null }>(
    scope,
    `SELECT directory, strategy FROM ${PgScope.table(scope, "project_directory")}
     WHERE app_id = $1 AND user_id = $2 AND project_id = $3
     ORDER BY time_created DESC, directory ASC`,
    [scope.tenant.app_id, scope.tenant.user_id, projectID],
  ).pipe(Effect.map((rows) => rows.map((row) => ({ directory: row.directory, strategy: row.strategy ?? undefined }))))

export const getDirectory = (scope: PgScope.Scope, input: { readonly projectID: string; readonly directory: string }) =>
  PgScope.one<{ directory: string; strategy: string | null }>(
    scope,
    `SELECT directory, strategy FROM ${PgScope.table(scope, "project_directory")}
     WHERE app_id = $1 AND user_id = $2 AND project_id = $3 AND directory = $4`,
    [scope.tenant.app_id, scope.tenant.user_id, input.projectID, input.directory],
  ).pipe(Effect.map((row) => (row ? { directory: row.directory, strategy: row.strategy ?? undefined } : undefined)))

export const createDirectory = (scope: PgScope.Scope, input: {
  readonly projectID: string
  readonly directory: string
  readonly strategy?: string
  readonly behavior?: "ignore" | "replace"
}) =>
  Effect.gen(function* () {
    if (input.behavior === "replace") {
      const result = yield* PgScope.one<{ directory: string }>(
        scope,
        `INSERT INTO ${PgScope.table(scope, "project_directory")}
           (app_id, user_id, project_id, directory, strategy, time_created)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (app_id, user_id, project_id, directory)
         DO UPDATE SET strategy = EXCLUDED.strategy
         WHERE $7::boolean`,
        [
          scope.tenant.app_id,
          scope.tenant.user_id,
          input.projectID,
          input.directory,
          input.strategy ?? null,
          Date.now(),
          true,
        ],
      )
      return result !== undefined
    }
    const inserted = yield* PgScope.one<{ directory: string }>(
      scope,
      `INSERT INTO ${PgScope.table(scope, "project_directory")}
         (app_id, user_id, project_id, directory, strategy, time_created)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (app_id, user_id, project_id, directory) DO NOTHING
       RETURNING directory`,
      [
        scope.tenant.app_id,
        scope.tenant.user_id,
        input.projectID,
        input.directory,
        input.strategy ?? null,
        Date.now(),
      ],
    )
    return inserted !== undefined
  })

export const removeDirectory = (scope: PgScope.Scope, input: { readonly projectID: string; readonly directory: string }) =>
  PgScope.one<{ directory: string }>(
    scope,
    `DELETE FROM ${PgScope.table(scope, "project_directory")}
     WHERE app_id = $1 AND user_id = $2 AND project_id = $3 AND directory = $4
     RETURNING directory`,
    [scope.tenant.app_id, scope.tenant.user_id, input.projectID, input.directory],
  ).pipe(Effect.map((row) => row !== undefined))

const normalizeProject = (row: Record<string, unknown>) => ({
  ...row,
  sandboxes: PgScope.parseJson(row.sandboxes) as unknown,
  commands: PgScope.parseJson(row.commands) as unknown,
})

export const getProjectRow = (scope: PgScope.Scope, id: string) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "project")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalizeProject(row) : undefined)))

export const listProjectRows = (scope: PgScope.Scope) =>
  PgScope.rows<Record<string, unknown>>(
    scope,
    `SELECT * FROM ${PgScope.table(scope, "project")}
     WHERE app_id = $1 AND user_id = $2`,
    [scope.tenant.app_id, scope.tenant.user_id],
  ).pipe(Effect.map((rows) => rows.map(normalizeProject)))

export const upsertProject = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly worktree: string
    readonly vcs?: string | null
    readonly name?: string | null
    readonly icon_url?: string | null
    readonly icon_url_override?: string | null
    readonly icon_color?: string | null
    readonly time_created: number
    readonly time_updated: number
    readonly time_initialized?: number | null
    readonly sandboxes: ReadonlyArray<string>
    readonly commands?: unknown
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "project")} (
       app_id, user_id, id, worktree, vcs, name, icon_url, icon_url_override, icon_color,
       time_created, time_updated, time_initialized, sandboxes, commands
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb)
     ON CONFLICT (app_id, user_id, id) DO UPDATE SET
       worktree = EXCLUDED.worktree,
       vcs = EXCLUDED.vcs,
       name = EXCLUDED.name,
       icon_url = EXCLUDED.icon_url,
       icon_url_override = EXCLUDED.icon_url_override,
       icon_color = EXCLUDED.icon_color,
       time_updated = EXCLUDED.time_updated,
       time_initialized = EXCLUDED.time_initialized,
       sandboxes = EXCLUDED.sandboxes,
       commands = EXCLUDED.commands`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.worktree,
      input.vcs ?? null,
      input.name ?? null,
      input.icon_url ?? null,
      input.icon_url_override ?? null,
      input.icon_color ?? null,
      input.time_created,
      input.time_updated,
      input.time_initialized ?? null,
      PgScope.json(input.sandboxes),
      input.commands === undefined ? null : PgScope.json(input.commands),
    ],
  )

export const updateProject = (
  scope: PgScope.Scope,
  input: {
    readonly id: string
    readonly name?: string
    readonly icon_url?: string
    readonly icon_url_override?: string
    readonly icon_color?: string
    readonly commands?: unknown
    readonly time_updated: number
  },
) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `UPDATE ${PgScope.table(scope, "project")}
     SET name = COALESCE($4, name),
         icon_url = COALESCE($5, icon_url),
         icon_url_override = COALESCE($6, icon_url_override),
         icon_color = COALESCE($7, icon_color),
         commands = COALESCE($8::jsonb, commands),
         time_updated = $9
     WHERE app_id = $1 AND user_id = $2 AND id = $3
     RETURNING *`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.name ?? null,
      input.icon_url ?? null,
      input.icon_url_override ?? null,
      input.icon_color ?? null,
      input.commands === undefined ? null : PgScope.json(input.commands),
      input.time_updated,
    ],
  ).pipe(Effect.map((row) => (row ? normalizeProject(row) : undefined)))

export const setProjectInitialized = (scope: PgScope.Scope, id: string, time: number) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "project")}
     SET time_initialized = $4
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id, time],
  )

export const updateProjectSandboxes = (
  scope: PgScope.Scope,
  input: { readonly id: string; readonly sandboxes: ReadonlyArray<string>; readonly time_updated: number },
) =>
  PgScope.one<Record<string, unknown>>(
    scope,
    `UPDATE ${PgScope.table(scope, "project")}
     SET sandboxes = $4::jsonb, time_updated = $5
     WHERE app_id = $1 AND user_id = $2 AND id = $3
     RETURNING *`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      PgScope.json(input.sandboxes),
      input.time_updated,
    ],
  ).pipe(Effect.map((row) => (row ? normalizeProject(row) : undefined)))

export const migrateSessionsProject = (
  scope: PgScope.Scope,
  input: { readonly fromProjectID: string; readonly toProjectID: string; readonly directory: string },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "session")}
     SET project_id = $4
     WHERE app_id = $1 AND user_id = $2 AND project_id = $3 AND directory = $5
       AND time_created >= $6 AND time_created < $7`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.fromProjectID,
      input.toProjectID,
      input.directory,
      scope.window.timeFrom,
      scope.window.timeTo,
    ],
  )
