export * as PgScope from "./pg-scope"

import { Context, Effect, Exit, Option } from "effect"
import type postgres from "postgres"
import { Database } from "./database"
import { PgClient } from "./pg-client"
import { PgConfig } from "./pg-config"
import { PgTenant } from "./pg-tenant"
import { PgWindow } from "./pg-window"

export class WindowContext extends Context.Service<WindowContext, PgWindow.Range | undefined>()(
  "@opencode/v2/PgWindowContext",
) {}

export class TransactionContext extends Context.Service<TransactionContext, postgres.Sql | undefined>()(
  "@opencode/v2/PgTransactionContext",
) {}

export type Executor = Pick<postgres.Sql, "unsafe">

export interface Scope {
  readonly client: PgClient.Client
  readonly config: PgConfig.Config
  readonly tenant: PgTenant.Tenant
  readonly window: PgWindow.Range
  readonly executor: Executor
  readonly inTransaction: boolean
}

export class QueryError extends Error {
  override name = "PgScope.QueryError"
  readonly code: string | undefined
  readonly constraint: string | undefined
}

export class WriteError extends Error {
  override name = "PgScope.WriteError"
}

export function writeTime(value: unknown, field: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new WriteError(`${field} must be a non-negative integer UTC epoch millisecond timestamp`)
  }
  return value
}

let savepointCounter = 0

export const accessWith = (database: Database.Interface) =>
  Effect.gen(function* () {
    if (!database.pg) return yield* Effect.die(new Error("PostgreSQL storage is not active"))
    const tenant = yield* Effect.serviceOption(PgTenant.TenantContext)
    if (Option.isNone(tenant) || tenant.value === undefined) {
      return yield* Effect.die(new PgTenant.TenantMissingError("tenant context is missing"))
    }
    const window = yield* Effect.serviceOption(WindowContext)
    const transaction = yield* Effect.serviceOption(TransactionContext)
    const tx = Option.getOrUndefined(transaction)
    return {
      client: database.pg,
      config: database.pg.config,
      tenant: tenant.value,
      window: Option.getOrUndefined(window) ?? PgWindow.recent(database.pg.config.recentMonths),
      executor: tx ?? database.pg.sql,
      inTransaction: tx !== undefined,
    } satisfies Scope
  })

export const childScope = (scope: Scope) =>
  Effect.gen(function* () {
    const transaction = yield* Effect.serviceOption(TransactionContext)
    const executor = Option.getOrUndefined(transaction)
    if (!executor || executor === scope.executor) return scope
    return { ...scope, executor, inTransaction: true } satisfies Scope
  })

export const access = Effect.gen(function* () {
  const database = yield* Database.Service
  return yield* accessWith(database)
})

export function range(scope: Scope, override?: PgWindow.Range) {
  const value = override ?? scope.window
  if (value.timeFrom >= value.timeTo) throw new PgWindow.WindowError("time_from must be less than time_to")
  return value
}

export function table(scope: Pick<Scope, "config">, name: string) {
  return `"${scope.config.schema}"."${scope.config.tablePrefix}${name}"`
}

export function rows<T = Record<string, unknown>>(scope: Scope, text: string, params: unknown[] = []) {
  return Effect.tryPromise({
    try: () => scope.executor.unsafe(text, params as never[]) as Promise<T[]>,
    catch: (error) => {
      const cause = error as { code?: string; constraint_name?: string; message?: string }
      const failure = new QueryError(cause.message ?? String(error))
      Object.assign(failure, { code: cause.code, constraint: cause.constraint_name, cause: error })
      return failure
    },
  }).pipe(Effect.orDie)
}

export function one<T = Record<string, unknown>>(scope: Scope, text: string, params: unknown[] = []) {
  return rows<T>(scope, text, params).pipe(Effect.map((result) => result[0]))
}

export function execute(scope: Scope, text: string, params: unknown[] = []) {
  return rows(scope, text, params).pipe(Effect.asVoid)
}

export function transaction<A, E, R>(database: Database.Interface, effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const scope = yield* accessWith(database)
    if (scope.inTransaction) return yield* savepoint(scope, effect)
    return yield* topLevel(scope, effect)
  })
}

export function transactionGenerator<A, E, R>(scope: Scope, effect: Effect.Effect<A, E, R>) {
  if (scope.inTransaction) return savepoint(scope, effect)
  return topLevel(scope, effect)
}

function topLevel<A, E, R>(scope: Scope, effect: Effect.Effect<A, E, R>) {
  return Effect.scoped(
    Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const reserved = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => scope.client.sql.reserve(),
          catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.orDie),
        (connection) =>
          Effect.sync(() => {
            connection.release()
          }),
      )
      yield* Effect.tryPromise({
        try: () => reserved.unsafe("BEGIN"),
        catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.orDie)
      const exit = yield* Effect.exit(
        restore(effect.pipe(Effect.provideService(TransactionContext, reserved))),
      )
      if (Exit.isSuccess(exit)) {
        yield* Effect.tryPromise({
          try: () => reserved.unsafe("COMMIT"),
          catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.orDie)
        return exit.value
      }
      yield* Effect.tryPromise({
        try: () => reserved.unsafe("ROLLBACK"),
        catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.ignore)
      return yield* Effect.failCause(exit.cause)
    }),
  ))
}

function savepoint<A, E, R>(scope: Scope, effect: Effect.Effect<A, E, R>) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const name = `oc_sp_${++savepointCounter}`
      yield* Effect.tryPromise({
        try: () => scope.executor.unsafe(`SAVEPOINT ${name}`),
        catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.orDie)
      const exit = yield* Effect.exit(restore(effect))
      if (Exit.isSuccess(exit)) {
        yield* Effect.tryPromise({
          try: () => scope.executor.unsafe(`RELEASE SAVEPOINT ${name}`),
          catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.orDie)
        return exit.value
      }
      yield* Effect.tryPromise({
        try: () => scope.executor.unsafe(`ROLLBACK TO SAVEPOINT ${name}`),
        catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.ignore)
      yield* Effect.tryPromise({
        try: () => scope.executor.unsafe(`RELEASE SAVEPOINT ${name}`),
        catch: (error) => new QueryError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.ignore)
      return yield* Effect.failCause(exit.cause)
    }),
  )
}

export function json(value: unknown) {
  if (value === null || value === undefined) return value
  return JSON.stringify(value)
}

export function parseJson<T>(value: unknown): T {
  if (typeof value !== "string") return value as T
  try {
    return JSON.parse(value) as T
  } catch {
    return value as T
  }
}
