export * as PgConfig from "./pg-config"

export type Storage = "sqlite" | "postgres"

export interface Config {
  storage: "postgres"
  url: string
  username: string
  password: string
  schema: "opencode" | "public"
  tablePrefix: "" | "oc_"
  maxPoolSize: number
  connectTimeoutMs: number
  statementTimeoutMs: number
  eventRetentionDays: number
  recentMonths: number
  database: string
}

export class PgConfigError extends Error {
  override name = "PgConfigError"
}

export function storage(env: Record<string, string | undefined> = process.env): Storage {
  const raw = env["OPENCODE_STORAGE"]
  if (raw === undefined || raw === "") return "sqlite"
  if (raw === "sqlite" || raw === "postgres") return raw
  throw new PgConfigError("OPENCODE_STORAGE must be 'sqlite' or 'postgres'")
}

export function load(env: Record<string, string | undefined> = process.env): Config | undefined {
  const mode = storage(env)
  if (mode === "sqlite") return undefined

  const url = requireEnv(env, "OPENCODE_PG_URL")
  const parsed = parseUrl(url)
  const username = requireEnv(env, "OPENCODE_PG_USERNAME")
  const password = requireEnv(env, "OPENCODE_PG_PASSWORD")
  const schema = parseSchema(env["OPENCODE_PG_SCHEMA"])

  return {
    storage: "postgres",
    url,
    username,
    password,
    schema,
    tablePrefix: schema === "public" ? "oc_" : "",
    maxPoolSize: parseInteger(env, "OPENCODE_PG_MAX_POOL_SIZE", 20, 1, Number.MAX_SAFE_INTEGER),
    connectTimeoutMs: parseInteger(env, "OPENCODE_PG_CONNECT_TIMEOUT_MS", 10000, 1, Number.MAX_SAFE_INTEGER),
    statementTimeoutMs: parseInteger(env, "OPENCODE_PG_STATEMENT_TIMEOUT_MS", 30000, 1, Number.MAX_SAFE_INTEGER),
    eventRetentionDays: parseInteger(env, "OPENCODE_PG_EVENT_RETENTION_DAYS", 30, 0, Number.MAX_SAFE_INTEGER),
    recentMonths: parseInteger(env, "OPENCODE_PG_RECENT_MONTHS", 6, 1, 36),
    database: parsed.database,
  }
}

export function tableName(config: Pick<Config, "tablePrefix">, name: string) {
  return `${config.tablePrefix}${name}`
}

function requireEnv(env: Record<string, string | undefined>, key: string) {
  const value = env[key]
  if (value === undefined || value === "") throw new PgConfigError(`${key} is required when OPENCODE_STORAGE=postgres`)
  return value
}

function parseUrl(raw: string) {
  if (!raw.startsWith("postgres://") && !raw.startsWith("postgresql://")) {
    throw new PgConfigError("OPENCODE_PG_URL must start with postgres:// or postgresql://")
  }
  const authority = raw.slice(raw.indexOf("://") + 3).split("/")[0]
  if (authority.includes("@")) {
    throw new PgConfigError("OPENCODE_PG_URL must not contain userinfo")
  }

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PgConfigError("OPENCODE_PG_URL is not a valid URL")
  }
  if (url.username !== "" || url.password !== "") {
    throw new PgConfigError("OPENCODE_PG_URL must not contain userinfo")
  }
  if (url.hostname === "") throw new PgConfigError("OPENCODE_PG_URL must include a host")
  const path = url.pathname.replace(/^\/+/, "")
  if (path === "" || path.includes("/")) {
    throw new PgConfigError("OPENCODE_PG_URL must include a database name in the path")
  }
  return { database: decodeURIComponent(path) }
}

function parseSchema(raw: string | undefined): "opencode" | "public" {
  if (raw === undefined || raw === "") return "opencode"
  if (raw === "opencode" || raw === "public") return raw
  throw new PgConfigError("OPENCODE_PG_SCHEMA must be 'opencode' or 'public'")
}

function parseInteger(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = env[key]
  if (raw === undefined || raw === "") return fallback
  if (!/^[0-9]+$/.test(raw)) throw new PgConfigError(`${key} must be an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new PgConfigError(`${key} must be between ${min} and ${max}`)
  }
  return value
}
