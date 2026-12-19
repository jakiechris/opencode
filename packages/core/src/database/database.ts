export * as Database from "./database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration"
import { InstallationChannel } from "../installation/version"
import { LayerNode } from "../effect/layer-node"
import { PgClient } from "./pg-client"
import { PgConfig } from "./pg-config"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
  storage: "sqlite" | "postgres"
  pg: PgClient.Client | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/storage/Database") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    // NFS 安全:关闭 WAL,改用 DELETE 回滚日志模式。
    // WAL 的 -shm 走 mmap、跨进程锁走 fcntl,二者在 NFS 上均不可靠,是写坏主因。
    // DELETE 模式不产生 -wal/-shm,绕开这两个病根。
    yield* db.run("PRAGMA journal_mode = DELETE")
    yield* db.run("PRAGMA synchronous = FULL")
    yield* db.run("PRAGMA busy_timeout = 30000")
    yield* db.run("PRAGMA cache_size = -64000")
    yield* db.run("PRAGMA foreign_keys = ON")
    yield* DatabaseMigration.apply(db)

    return { db, storage: "sqlite" as const, pg: undefined }
  }).pipe(Effect.orDie),
)

export function layerFromPath(filename: string) {
  return layer.pipe(Layer.provide(sqliteLayer({ filename })))
}

export function path() {
  if (Flag.OPENCODE_DB) {
    if (Flag.OPENCODE_DB === ":memory:" || isAbsolute(Flag.OPENCODE_DB)) return Flag.OPENCODE_DB
    return join(Global.Path.data, Flag.OPENCODE_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  )
    return join(Global.Path.data, "opencode.db")
  return join(Global.Path.data, `opencode-${InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
}

// postgres mode validates configuration and the DBA-managed schema at startup.
// It never opens SQLite or runs SQLite migrations. SQLite consumers must not be
// used until their PostgreSQL repositories are selected by the services.
const postgresLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Effect.try({
      try: () => PgConfig.load(process.env),
      catch: (error) => error,
    }).pipe(
      Effect.tapError((error) => Effect.logError(`[Database] invalid PostgreSQL configuration`, error)),
      Effect.orDie,
    )
    if (!config) return yield* Effect.die(new Error("PostgreSQL storage selected without configuration"))
    const client = yield* Effect.tryPromise({
      try: () => PgClient.start(config),
      catch: (error) => error,
    }).pipe(
      Effect.tapError((error) => Effect.logError(`[Database] PostgreSQL startup validation failed`, error)),
      Effect.orDie,
    )
    return Layer.succeed(Service, {
      db: undefined as unknown as DatabaseShape,
      storage: "postgres" as const,
      pg: client,
    })
  }),
)

export const defaultLayer = Layer.unwrap(
  Effect.gen(function* () {
    if (PgConfig.storage(process.env) === "postgres") return postgresLayer
    return layerFromPath(path())
  }),
).pipe(Layer.provide(Global.defaultLayer))

export const node = LayerNode.make(defaultLayer, [])
