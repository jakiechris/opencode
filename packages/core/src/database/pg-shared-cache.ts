export * as PgSharedCache from "./pg-shared-cache"

import { createHash, randomUUID } from "node:crypto"
import { lstat, readdir } from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Exit } from "effect"
import type { Database } from "./database"
import { PgScope } from "./pg-scope"

const NOW = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

export interface Entry<T = unknown> {
  readonly namespace: string
  readonly cacheKey: string
  readonly fingerprint: string
  readonly payload: T
}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`
}

const IGNORED = new Set(["node_modules", ".git", "dist", ".venv"])

export interface ManifestEntry {
  readonly path: string
  readonly size: number
  readonly mtimeNs: string
  readonly type: "file" | "dir" | "symlink"
}

export interface Manifest {
  readonly root: string
  readonly missing: boolean
  readonly rootMtimeNs: string
  readonly entries: ManifestEntry[]
}

const snapshots = new Map<string, { manifest: Manifest; fingerprint: string }>()

async function statEntry(full: string) {
  return lstat(full, { bigint: true }).catch(() => undefined)
}

async function sameEntry(full: string, entry: ManifestEntry) {
  const stat = await statEntry(full)
  if (!stat) return false
  const type = stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "file"
  return type === entry.type && stat.size.toString() === String(entry.size) && stat.mtimeNs.toString() === entry.mtimeNs
}

export interface ManifestMeta {
  readonly manifest: Manifest
  readonly fingerprint: string
  readonly cacheHit: boolean
  readonly reason: string
  readonly checked: number
}

export async function manifestWithMeta(root: string, options: {
  readonly filterKey?: string
  readonly filter?: (relative: string, type: ManifestEntry["type"]) => boolean
  readonly maxDepth?: number
  readonly limit?: number
} = {}): Promise<ManifestMeta> {
  const normalized = path.resolve(root)
  const cacheKey = `${normalized}\0${options.filterKey ?? "*"}`
  const cached = snapshots.get(cacheKey)
  if (cached && !cached.manifest.missing) {
    const rootStat = await statEntry(normalized)
    if (!rootStat) return rebuild(normalized, cacheKey, options, "root-removed")
    if (rootStat.mtimeNs.toString() !== cached.manifest.rootMtimeNs) {
      return rebuild(normalized, cacheKey, options, "root-mtime-changed")
    }
    for (const entry of cached.manifest.entries) {
      if (!(await sameEntry(path.join(normalized, entry.path), entry))) {
        return rebuild(normalized, cacheKey, options, `entry-changed:${entry.path}`)
      }
    }
    return {
      manifest: cached.manifest,
      fingerprint: cached.fingerprint,
      cacheHit: true,
      reason: "snapshot-consistent",
      checked: cached.manifest.entries.length,
    }
  }
  return rebuild(normalized, cacheKey, options, cached?.manifest.missing ? "root-was-missing" : "snapshot-missing")
}

async function rebuild(
  normalized: string,
  cacheKey: string,
  options: NonNullable<Parameters<typeof manifestWithMeta>[1]>,
  reason: string,
): Promise<ManifestMeta> {
  const limit = options.limit ?? 5000
  const maxDepth = options.maxDepth ?? 8
  const entries: ManifestEntry[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (entries.length >= limit || depth > maxDepth) return
    const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const item of items.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (entries.length >= limit) return
      if (IGNORED.has(item.name)) continue
      const full = path.join(dir, item.name)
      const relative = path.relative(normalized, full).split(path.sep).join("/")
      const stat = await statEntry(full)
      if (!stat) continue
      const type = stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "file"
      if (type === "dir" || !options.filter || options.filter(relative, type)) {
        entries.push({
          path: relative,
          size: Number(stat.size),
          mtimeNs: stat.mtimeNs.toString(),
          type,
        })
      }
      if (type === "dir") await walk(full, depth + 1)
    }
  }
  const rootStat = await statEntry(normalized)
  const manifest: Manifest = rootStat
    ? {
        root: normalized,
        missing: false,
        rootMtimeNs: rootStat.mtimeNs.toString(),
        entries,
      }
    : { root: normalized, missing: true, rootMtimeNs: "0", entries }
  if (rootStat) await walk(normalized, 0)
  const value = fingerprint(manifest)
  snapshots.set(cacheKey, { manifest, fingerprint: value })
  return {
    manifest,
    fingerprint: value,
    cacheHit: false,
    reason: rootStat ? reason : "root-missing",
    checked: entries.length,
  }
}

export async function manifest(root: string, options?: Parameters<typeof manifestWithMeta>[1]): Promise<Manifest> {
  return (await manifestWithMeta(root, options)).manifest
}

export async function manifestFingerprint(root: string, options?: Parameters<typeof manifestWithMeta>[1]) {
  return (await manifestWithMeta(root, options)).fingerprint
}

export function invalidateManifestCache(root?: string) {
  if (!root) {
    snapshots.clear()
    return
  }
  const normalized = path.resolve(root)
  for (const key of [...snapshots.keys()]) {
    if (key.startsWith(`${normalized}\0`)) snapshots.delete(key)
  }
}

export function canonicalJSON(value: unknown) {
  return canonical(value)
}

export const get = <T = unknown>(scope: PgScope.Scope, namespace: string, cacheKey: string, expected: string) =>
  PgScope.one<{ payload: T }>(
    scope,
    `SELECT payload FROM ${PgScope.table(scope, "ns_shared_cache")}
     WHERE app_id = $1 AND user_id = $2 AND namespace = $3 AND cache_key = $4
       AND fingerprint = $5 AND lock_owner IS NULL
       AND (expires_at IS NULL OR expires_at > ${NOW})`,
    [scope.tenant.app_id, scope.tenant.user_id, namespace, cacheKey, expected],
  ).pipe(Effect.map((row) => (row === undefined ? undefined : PgScope.parseJson<T>(row.payload))))

export const acquire = (
  scope: PgScope.Scope,
  input: {
    readonly namespace: string
    readonly cacheKey: string
    readonly scopeKey: string
    readonly fingerprint: string
    readonly owner: string
    readonly ttlMs: number
  },
) =>
  PgScope.one<{ acquired: boolean }>(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_shared_cache")} AS ns_shared_cache
       (app_id, user_id, namespace, cache_key, scope_key, fingerprint,
        schema_version, payload, lock_owner, lock_expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 1, '{}'::jsonb, $7, ${NOW} + $8, ${NOW})
     ON CONFLICT (app_id, user_id, namespace, cache_key) DO UPDATE
     SET lock_owner = EXCLUDED.lock_owner,
         lock_expires_at = EXCLUDED.lock_expires_at,
         scope_key = EXCLUDED.scope_key,
         fingerprint = EXCLUDED.fingerprint,
         schema_version = EXCLUDED.schema_version,
         updated_at = EXCLUDED.updated_at
     WHERE ns_shared_cache.fingerprint <> EXCLUDED.fingerprint
        OR (ns_shared_cache.expires_at IS NOT NULL AND ns_shared_cache.expires_at <= ${NOW})
        OR ns_shared_cache.lock_owner IS NULL
        OR ns_shared_cache.lock_expires_at <= ${NOW}
     RETURNING lock_owner = $7 AS acquired`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.namespace,
      input.cacheKey,
      input.scopeKey,
      input.fingerprint,
      input.owner,
      input.ttlMs,
    ],
  ).pipe(Effect.map((row) => row?.acquired === true))

export const put = (
  scope: PgScope.Scope,
  input: {
    readonly namespace: string
    readonly cacheKey: string
    readonly scopeKey: string
    readonly fingerprint: string
    readonly payload: unknown
    readonly owner: string
    readonly ttlMs: number
    readonly expiresInMs?: number
  },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_shared_cache")}
     SET payload = $1::jsonb,
         scope_key = $2,
         fingerprint = $3,
         schema_version = 1,
         lock_owner = NULL,
         lock_expires_at = NULL,
         expires_at = CASE WHEN $4::bigint IS NULL THEN NULL ELSE ${NOW} + $4::bigint END,
         updated_at = ${NOW}
     WHERE app_id = $5 AND user_id = $6 AND namespace = $7 AND cache_key = $8
       AND (lock_owner = $9 OR lock_owner IS NULL OR lock_expires_at <= ${NOW})`,
    [
      PgScope.json(input.payload),
      input.scopeKey,
      input.fingerprint,
      input.expiresInMs ?? null,
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.namespace,
      input.cacheKey,
      input.owner,
    ],
  )

export const set = (
  scope: PgScope.Scope,
  input: {
    readonly namespace: string
    readonly cacheKey: string
    readonly scopeKey: string
    readonly fingerprint: string
    readonly payload: unknown
    readonly expiresInMs?: number
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_shared_cache")}
       (app_id, user_id, namespace, cache_key, scope_key, fingerprint,
        schema_version, payload, expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb,
             CASE WHEN $8::bigint IS NULL THEN NULL ELSE ${NOW} + $8::bigint END, ${NOW})
     ON CONFLICT (app_id, user_id, namespace, cache_key) DO UPDATE
     SET scope_key = EXCLUDED.scope_key,
         fingerprint = EXCLUDED.fingerprint,
         schema_version = 1,
         payload = EXCLUDED.payload,
         lock_owner = NULL,
         lock_expires_at = NULL,
         expires_at = EXCLUDED.expires_at,
         updated_at = EXCLUDED.updated_at`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.namespace,
      input.cacheKey,
      input.scopeKey,
      input.fingerprint,
      PgScope.json(input.payload),
      input.expiresInMs ?? null,
    ],
  )

export const scopeRows = (scope: PgScope.Scope, scopeKey: string) =>
  PgScope.rows<{ namespace: string; cache_key: string; fingerprint: string }>(
    scope,
    `SELECT namespace, cache_key, fingerprint
     FROM ${PgScope.table(scope, "ns_shared_cache")}
     WHERE app_id = $1 AND user_id = $2 AND scope_key = $3
       AND namespace <> 'scope.version' AND lock_owner IS NULL
     ORDER BY namespace, cache_key`,
    [scope.tenant.app_id, scope.tenant.user_id, scopeKey],
  )

export const releaseLock = (
  scope: PgScope.Scope,
  input: {
    readonly namespace: string
    readonly cacheKey: string
    readonly owner: string
  },
) =>
  PgScope.execute(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_shared_cache")}
     SET lock_owner = NULL, lock_expires_at = NULL, expires_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND namespace = $3 AND cache_key = $4
       AND lock_owner = $5`,
    [scope.tenant.app_id, scope.tenant.user_id, input.namespace, input.cacheKey, input.owner],
  )

export const bumpScope = (scope: PgScope.Scope, namespace: string, scopeKey: string) =>
  PgScope.one<{ generation: number }>(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_shared_cache")} AS c
       (app_id, user_id, namespace, cache_key, scope_key, fingerprint, schema_version, payload, updated_at)
     VALUES ($1, $2, $3, $4, $4, 'scope-version', 1, '{"generation":1}'::jsonb, ${NOW})
     ON CONFLICT (app_id, user_id, namespace, cache_key) DO UPDATE
     SET payload = jsonb_set(
           c.payload, '{generation}',
           to_jsonb((coalesce((c.payload->>'generation')::bigint, 0) + 1))),
         updated_at = ${NOW}
     RETURNING (payload->>'generation')::bigint AS generation`,
    [scope.tenant.app_id, scope.tenant.user_id, namespace, scopeKey],
  )

export const scopeGeneration = (scope: PgScope.Scope, namespace: string, scopeKey: string) =>
  PgScope.one<{ generation: number }>(
    scope,
    `SELECT coalesce((payload->>'generation')::bigint, 0) AS generation
     FROM ${PgScope.table(scope, "ns_shared_cache")}
     WHERE app_id = $1 AND user_id = $2 AND namespace = $3 AND cache_key = $4`,
    [scope.tenant.app_id, scope.tenant.user_id, namespace, scopeKey],
  ).pipe(Effect.map((row) => row?.generation ?? 0))


export const effectiveFingerprint = (
  database: Database.Interface,
  scopeKey: string,
  diskFingerprint: string,
) =>
  Effect.gen(function* () {
    const scope = yield* PgScope.accessWith(database)
    const generation = yield* scopeGeneration(scope, "scope.version", scopeKey)
    const value = fingerprint({ disk: diskFingerprint, generation })
    return value
  })

export const prune = (scope: PgScope.Scope, limit = 1000) =>
  PgScope.execute(
    scope,
    `DELETE FROM ${PgScope.table(scope, "ns_shared_cache")}
     WHERE ctid IN (
       SELECT ctid FROM ${PgScope.table(scope, "ns_shared_cache")}
       WHERE app_id = $1 AND user_id = $2
         AND expires_at IS NOT NULL AND expires_at <= ${NOW}
         AND (lock_owner IS NULL OR lock_expires_at <= ${NOW})
       LIMIT $3
     )`,
    [scope.tenant.app_id, scope.tenant.user_id, limit],
  )

const inspectRow = (scope: PgScope.Scope, namespace: string, cacheKey: string) =>
  PgScope.one<{
    fingerprint: string
    lock_owner: string | null
    expired: boolean
    locked: boolean
    has_payload: boolean
  }>(
    scope,
    `SELECT fingerprint,
            lock_owner,
            (expires_at IS NOT NULL AND expires_at <= ${NOW}) AS expired,
            (lock_owner IS NOT NULL AND (lock_expires_at IS NULL OR lock_expires_at > ${NOW})) AS locked,
            (payload IS NOT NULL AND payload <> '{}'::jsonb) AS has_payload
     FROM ${PgScope.table(scope, "ns_shared_cache")}
     WHERE app_id = $1 AND user_id = $2 AND namespace = $3 AND cache_key = $4`,
    [scope.tenant.app_id, scope.tenant.user_id, namespace, cacheKey],
  )

export interface AuditRecord {
  readonly namespace: string
  readonly cacheKey: string
  readonly dbPresent: boolean
  readonly diskVsDb: "match" | "changed" | "expired" | "missing" | "locked" | "empty"
  readonly source: "database" | "disk"
}

export const Audit = Context.Reference<((record: AuditRecord) => void) | undefined>(
  "~opencode/PgSharedCache.Audit",
  { defaultValue: () => undefined },
)

function missState(
  row:
    | {
        fingerprint: string
        lock_owner: string | null
        expired: boolean
        locked: boolean
        has_payload: boolean
      }
    | undefined,
  expected: string,
): AuditRecord["diskVsDb"] {
  if (!row) return "missing"
  if (row.fingerprint !== expected) return "changed"
  if (row.expired) return "expired"
  if (row.locked) return "locked"
  if (!row.has_payload) return "empty"
  return "match"
}

export const getOrCompute = <A, E, R>(
  database: Database.Interface,
  input: {
    readonly namespace: string
    readonly cacheKey: string
    readonly scopeKey: string
    readonly fingerprint: string
    readonly owner: string
    readonly ttlMs?: number
    readonly expiresInMs?: number
    readonly serialize?: (value: A) => unknown
    readonly deserialize?: (value: unknown) => A
  },
  compute: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const scope = yield* PgScope.accessWith(database)
    const audit = yield* Audit
    const report = (record: Omit<AuditRecord, "namespace" | "cacheKey">) =>
      audit?.({
        namespace: input.namespace,
        cacheKey: input.cacheKey,
        ...record,
      })

    const cached = yield* get<unknown>(scope, input.namespace, input.cacheKey, input.fingerprint)
    if (cached !== undefined) {
      report({ dbPresent: true, diskVsDb: "match", source: "database" })
      return (input.deserialize ?? ((value) => value as A))(cached)
    }

    const observed = yield* inspectRow(scope, input.namespace, input.cacheKey)
    const diskVsDb = missState(observed, input.fingerprint)

    const owner = `${input.owner}/${randomUUID()}`
    const acquired = yield* acquire(scope, { ...input, owner, ttlMs: input.ttlMs ?? 10_000 })
    if (acquired) {
      const computed = yield* compute.pipe(Effect.exit)
      if (Exit.isFailure(computed)) {
        yield* releaseLock(scope, { namespace: input.namespace, cacheKey: input.cacheKey, owner })
        return yield* Effect.failCause(computed.cause)
      }
      const payload = (input.serialize ?? ((item: A) => item))(computed.value)
      yield* put(scope, {
        namespace: input.namespace,
        cacheKey: input.cacheKey,
        scopeKey: input.scopeKey,
        fingerprint: input.fingerprint,
        payload,
        owner,
        ttlMs: input.ttlMs ?? 10_000,
        expiresInMs: input.expiresInMs,
      })
      const readback = yield* get<unknown>(scope, input.namespace, input.cacheKey, input.fingerprint)
      report({ dbPresent: observed !== undefined, diskVsDb, source: "disk" })
      if (readback !== undefined) return (input.deserialize ?? ((value) => value as A))(readback)
      return computed.value
    }

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      yield* Effect.sleep("100 millis")
      const value = yield* get<unknown>(scope, input.namespace, input.cacheKey, input.fingerprint)
      if (value !== undefined) {
        report({ dbPresent: true, diskVsDb: "match", source: "database" })
        return (input.deserialize ?? ((item) => item as A))(value)
      }
      const status = yield* PgScope.one<{ free: boolean }>(
        scope,
        `SELECT (lock_owner IS NULL OR lock_expires_at <= ${NOW}) AS free
         FROM ${PgScope.table(scope, "ns_shared_cache")}
         WHERE app_id = $1 AND user_id = $2 AND namespace = $3 AND cache_key = $4`,
        [scope.tenant.app_id, scope.tenant.user_id, input.namespace, input.cacheKey],
      )
      if (status?.free) break
    }

    const value = yield* compute
    const payload = (input.serialize ?? ((item: A) => item))(value)
    yield* put(scope, {
      namespace: input.namespace,
      cacheKey: input.cacheKey,
      scopeKey: input.scopeKey,
      fingerprint: input.fingerprint,
      payload,
      owner,
      ttlMs: input.ttlMs ?? 10_000,
      expiresInMs: input.expiresInMs,
    })
    const readback = yield* get<unknown>(scope, input.namespace, input.cacheKey, input.fingerprint)
    report({ dbPresent: observed !== undefined, diskVsDb, source: "disk" })
    if (readback !== undefined) return (input.deserialize ?? ((item) => item as A))(readback)
    return value
  })
