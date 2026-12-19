export * as PgRetention from "./pg-retention"

import type * as postgres from "postgres"
import type { PgConfig } from "./pg-config"

const BATCH_SIZE = 500
const INTERVAL_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export function tableName(config: PgConfig.Config) {
  return `"${config.schema}"."${config.tablePrefix}event"`
}

export async function purgeExpired(
  client: { readonly sql: postgres.Sql; readonly config: PgConfig.Config },
  nowMs = Date.now(),
): Promise<number> {
  if (client.config.eventRetentionDays === 0) return 0
  const cutoff = nowMs - client.config.eventRetentionDays * DAY_MS
  const table = tableName(client.config)
  let deleted = 0
  while (true) {
    const rows = await client.sql.unsafe(
      `WITH batch AS (
         SELECT app_id, user_id, id, time
         FROM ${table}
         WHERE time < $1
         LIMIT $2
       )
       DELETE FROM ${table} AS target
       USING batch
       WHERE target.app_id = batch.app_id
         AND target.user_id = batch.user_id
         AND target.id = batch.id
         AND target.time = batch.time
       RETURNING target.id`,
      [cutoff, BATCH_SIZE] as never[],
    )
    deleted += rows.length
    if (rows.length < BATCH_SIZE) return deleted
  }
}

export function schedule(
  client: { readonly sql: postgres.Sql; readonly config: PgConfig.Config },
  onError: (error: unknown) => void = () => {},
) {
  if (client.config.eventRetentionDays === 0) return () => {}
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    if (stopped) return
    void purgeExpired(client)
      .catch(onError)
      .finally(() => {
        if (stopped) return
        timer = setTimeout(run, INTERVAL_MS)
        timer.unref?.()
      })
  }
  timer = setTimeout(run, 0)
  timer.unref?.()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
