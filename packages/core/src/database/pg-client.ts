export * as PgClient from "./pg-client"

import postgres from "postgres"
import { PgConfig } from "./pg-config"
import { PgValidate } from "./pg-validate"
import { PgRetention } from "./pg-retention"

export interface Client {
  sql: postgres.Sql
  config: PgConfig.Config
  query: PgValidate.Query
  close(): Promise<void>
}

export function options(config: PgConfig.Config) {
  const url = new URL(config.url)
  const sslConfigured = url.searchParams.has("sslmode") || url.searchParams.has("ssl")
  return {
    username: config.username,
    password: config.password,
    max: config.maxPoolSize,
    connect_timeout: Math.max(1, Math.ceil(config.connectTimeoutMs / 1000)),
    idle_timeout: 20,
    // postgres.js defaults to SSL off, unlike libpq/JDBC's "prefer".
    ...(sslConfigured ? {} : { ssl: "prefer" as const }),
    onnotice: () => {},
    types: {
      number: {
        to: 0,
        from: [20, 21, 23, 26, 700, 701],
        serialize: (value: number | bigint) => "" + value,
        parse: (value: string) => +value,
      },
    },
    connection: {
      application_name: "opencode",
      statement_timeout: config.statementTimeoutMs,
      lock_timeout: config.statementTimeoutMs,
      search_path: `${config.schema}, pg_catalog`,
    },
  }
}

export async function start(config: PgConfig.Config, nowMs = Date.now()): Promise<Client> {
  const sql = postgres(config.url, options(config))
  const query: PgValidate.Query = async (text, params) => {
    const rows = await sql.unsafe(text, (params ?? []) as never[])
    return rows as unknown as Record<string, unknown>[]
  }
  let stopRetention: (() => void) | undefined
  try {
    await PgValidate.run(query, config, nowMs)
  } catch (error) {
    await sql.end({ timeout: 1 })
    throw error
  }
  const client = { sql, config, query, close: async () => { await sql.end() } }
  stopRetention = PgRetention.schedule(client, (error) => {
    console.warn("[Database] PostgreSQL event retention cleanup failed", error)
  })
  return {
    ...client,
    close: async () => {
      stopRetention?.()
      await sql.end()
    },
  }
}
