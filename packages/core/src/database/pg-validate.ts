export * as PgValidate from "./pg-validate"

import { PgConfig } from "./pg-config"
import { PgDdl } from "./pg-ddl"

export interface Query {
  (text: string, params?: unknown[]): Promise<Record<string, unknown>[]>
}

export class PgSchemaError extends Error {
  override name = "PgSchemaError"
  readonly failures: string[]
  constructor(failures: string[]) {
    super(`PostgreSQL schema validation failed: ${failures.join("; ")}`)
    this.failures = failures
  }
}

export async function run(query: Query, config: PgConfig.Config, nowMs = Date.now()) {
  const failures: string[] = []
  const qualified = (logical: string) => `"${config.schema}"."${PgConfig.tableName(config, logical)}"`

  try {
    await query("SELECT 1")
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new PgSchemaError([`database connection check (SELECT 1) failed: ${cause}`])
  }

  const schemaUsage = await query("SELECT has_schema_privilege(current_user, $1, 'USAGE') AS ok", [config.schema])
  if (schemaUsage[0]?.ok !== true) failures.push(`missing USAGE privilege on schema ${config.schema}`)

  for (const logical of PgDdl.TABLES) {
    const exists = await query("SELECT to_regclass($1) IS NOT NULL AS ok", [qualified(logical)])
    if (exists[0]?.ok !== true) {
      failures.push(`missing table ${qualified(logical)}`)
      continue
    }
    const privileges = logical === "data_migration" ? ["SELECT"] : ["SELECT", "INSERT", "UPDATE", "DELETE"]
    for (const privilege of privileges) {
      const allowed = await query("SELECT has_table_privilege(current_user, $1, $2) AS ok", [
        qualified(logical),
        privilege,
      ])
      if (allowed[0]?.ok !== true) {
        failures.push(`missing ${privilege} privilege on ${qualified(logical)}`)
      }
    }
  }

  const version = await query(
    `SELECT 1 AS ok FROM ${qualified("data_migration")} WHERE name = $1 LIMIT 1`,
    [PgDdl.SCHEMA_VERSION],
  )
  if (version.length === 0) failures.push(`missing schema version ${PgDdl.SCHEMA_VERSION} in data_migration`)

  const month = shanghaiMonth(nowMs)
  for (const logical of Object.keys(PgDdl.PARTITIONED) as PgDdl.Table[]) {
    const child = `${PgConfig.tableName(config, logical)}_${month.year}_${String(month.month).padStart(2, "0")}`
    const attached = await query(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class p ON p.oid = i.inhparent
         JOIN pg_namespace pn ON pn.oid = p.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND pn.nspname = $3 AND p.relname = $4
       ) AS ok`,
      [config.schema, child, config.schema, PgConfig.tableName(config, logical)],
    )
    if (attached[0]?.ok !== true) {
      failures.push(`missing current month partition ${qualified(child)} attached to ${qualified(logical)}`)
    }
  }

  if (failures.length > 0) throw new PgSchemaError(failures)
}

function shanghaiMonth(nowMs: number) {
  const date = new Date(nowMs + 8 * 3_600_000)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 }
}
