import { describe, expect, test } from "bun:test"
import { PgConfig } from "@opencode-ai/core/database/pg-config"
import { PgClient } from "@opencode-ai/core/database/pg-client"
import { PgValidate } from "@opencode-ai/core/database/pg-validate"
import { PgWindow } from "@opencode-ai/core/database/pg-window"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { PgDdl } from "@opencode-ai/core/database/pg-ddl"

const env = {
  OPENCODE_PG_URL: "postgresql://db.example:3019/laipllma?connect_timeout=10&statement_timeout=30000",
  OPENCODE_PG_USERNAME: "laipllmaopr",
  OPENCODE_PG_PASSWORD: "0I40T_!Yd",
}

describe("PgConfig", () => {
  test("defaults to sqlite", () => {
    expect(PgConfig.storage({})).toBe("sqlite")
    expect(PgConfig.load({})).toBeUndefined()
  })

  test("parses postgres config from environment", () => {
    expect(PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres" })).toEqual({
      storage: "postgres",
      url: env.OPENCODE_PG_URL,
      username: "laipllmaopr",
      password: "0I40T_!Yd",
      schema: "public",
      tablePrefix: "oc_",
      maxPoolSize: 20,
      connectTimeoutMs: 10000,
      statementTimeoutMs: 30000,
      eventRetentionDays: 30,
      recentMonths: 6,
      database: "laipllma",
    })
  })

  test("always uses public schema with oc_ table prefix", () => {
    const config = PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_SCHEMA: "opencode" })!
    expect(config.schema).toBe("public")
    expect(config.tablePrefix).toBe("oc_")
    expect(PgConfig.tableName(config, "session")).toBe("oc_session")
  })

  test("rejects invalid storage, missing credentials, URL userinfo and recent months", () => {
    expect(() => PgConfig.load({ OPENCODE_STORAGE: "mysql" })).toThrow()
    expect(() => PgConfig.load({ OPENCODE_STORAGE: "postgres" })).toThrow(/OPENCODE_PG_URL/)
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_URL: "postgres://u:p@h/db" })).toThrow(/userinfo/)
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_URL: "postgresql://h:1" })).toThrow(/database/)
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_RECENT_MONTHS: "0" })).toThrow()
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_RECENT_MONTHS: "37" })).toThrow()
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_RECENT_MONTHS: "6.5" })).toThrow()
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_MAX_POOL_SIZE: "-1" })).toThrow()
    expect(() => PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres", OPENCODE_PG_EVENT_RETENTION_DAYS: "0" })).not.toThrow()
  })

  test("defaults SSL to prefer unless the URL configures it", () => {
    const config = PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres" })!
    expect(PgClient.options(config).ssl).toBe("prefer")
    const explicit = PgConfig.load({
      ...env,
      OPENCODE_STORAGE: "postgres",
      OPENCODE_PG_URL: "postgresql://db.example:3019/laipllma?sslmode=require",
    })!
    expect("ssl" in PgClient.options(explicit)).toBe(false)
  })
})

describe("PgValidate", () => {
  test("includes the underlying connection error", async () => {
    const config = PgConfig.load({ ...env, OPENCODE_STORAGE: "postgres" })!
    const error = await PgValidate.run(async () => {
      throw new Error("ECONNREFUSED 30.181.76.210:3019")
    }, config, 1).then(
      () => undefined,
      (error) => error,
    )
    expect(error).toBeInstanceOf(PgValidate.PgSchemaError)
    expect(error.message).toContain("ECONNREFUSED 30.181.76.210:3019")
  })
})

describe("PgWindow", () => {
  test("computes Asia/Shanghai month boundaries as UTC ms", () => {
    expect(PgWindow.monthBounds(2026, 1)).toEqual({ timeFrom: 1767196800000, timeTo: 1769875200000 })
    expect(PgWindow.monthBounds(2026, 12)).toEqual({ timeFrom: 1796054400000, timeTo: 1798732800000 })
  })

  test("computes recent N calendar months", () => {
    const now = Date.parse("2026-12-18T00:00:00Z")
    expect(PgWindow.recent(6, now)).toEqual({
      timeFrom: PgWindow.monthStart(2026, 7),
      timeTo: PgWindow.monthStart(2027, 1),
    })
    expect(PgWindow.recent(1, now)).toEqual(PgWindow.monthBounds(2026, 12))
    const jan = Date.parse("2026-01-02T00:00:00Z")
    expect(PgWindow.recent(2, jan)).toEqual({
      timeFrom: PgWindow.monthStart(2025, 12),
      timeTo: PgWindow.monthStart(2026, 2),
    })
  })

  test("resolves explicit endpoints and rejects invalid ranges", () => {
    const now = Date.parse("2026-12-18T00:00:00Z")
    const def = PgWindow.recent(6, now)
    expect(PgWindow.resolve(6, now)).toEqual(def)
    expect(PgWindow.resolve(6, now, String(def.timeTo - 1000))).toEqual({
      timeFrom: def.timeTo - 1000,
      timeTo: def.timeTo,
    })
    expect(PgWindow.resolve(6, now, undefined, "1800000000000")).toEqual({ timeFrom: def.timeFrom, timeTo: 1800000000000 })
    expect(() => PgWindow.resolve(6, now, "abc")).toThrow()
    expect(() => PgWindow.resolve(6, now, "-1")).toThrow()
    expect(() => PgWindow.resolve(6, now, "200", "200")).toThrow()
    expect(() => PgWindow.resolve(6, now, "200", "100")).toThrow()
  })
})

describe("PgTenant", () => {
  test("parses tenant fields and preserves all metadata fields", () => {
    const parsed = PgTenant.parseHeader(
      JSON.stringify({ app_id: "my-app", user_id: "user-123", "trace-source": "gateway", reqId: "req-001" }),
    )
    expect(parsed).toEqual({
      tenant: { app_id: "my-app", user_id: "user-123" },
      metadata: { app_id: "my-app", user_id: "user-123", "trace-source": "gateway", reqId: "req-001" },
    })
    expect(JSON.parse(PgTenant.serializeHeader(parsed.tenant, parsed.metadata))).toEqual({
      "trace-source": "gateway",
      reqId: "req-001",
      app_id: "my-app",
      user_id: "user-123",
    })
  })

  test("rejects missing, malformed and invalid identifiers", () => {
    expect(() => PgTenant.parseHeader(undefined)).toThrow()
    expect(() => PgTenant.parseHeader("not-json")).toThrow()
    expect(() => PgTenant.parseHeader("[]")).toThrow()
    expect(() => PgTenant.parseHeader("null")).toThrow()
    expect(() => PgTenant.parseHeader(JSON.stringify({ app_id: "a" }))).toThrow()
    expect(() => PgTenant.parseHeader(JSON.stringify({ app_id: "", user_id: "u" }))).toThrow()
    expect(() => PgTenant.parseHeader(JSON.stringify({ app_id: "a b", user_id: "u" }))).toThrow()
    expect(() => PgTenant.parseHeader(JSON.stringify({ app_id: "a", user_id: "u".repeat(129) }))).toThrow()
    expect(() => PgTenant.parseHeader(JSON.stringify({ app_id: 1, user_id: "u" }))).toThrow()
  })

  test("preserves all fields in persisted metadata", () => {
    const metadata = { app_id: "spoofed", user_id: "spoofed", reqId: "req-1", nested: { app_id: "kept" } }
    expect(PgTenant.sanitizeMetadata(metadata)).toEqual({
      app_id: "spoofed",
      user_id: "spoofed",
      reqId: "req-1",
      nested: { app_id: "kept" },
    })
    expect(metadata).toEqual({ app_id: "spoofed", user_id: "spoofed", reqId: "req-1", nested: { app_id: "kept" } })
    expect(PgTenant.sanitizeMetadata(undefined)).toBeUndefined()
    expect(PgTenant.sanitizeMetadata({ app_id: "a", user_id: "u" })).toEqual({ app_id: "a", user_id: "u" })
  })

  test("matches only identical tenants and never mixes tenantless and scoped values", () => {
    const alice = { app_id: "app-a", user_id: "alice" }
    const sameAlice = { app_id: "app-a", user_id: "alice" }
    const bob = { app_id: "app-a", user_id: "bob" }
    const otherApp = { app_id: "app-b", user_id: "alice" }

    expect(PgTenant.sameTenant(alice, sameAlice)).toBe(true)
    expect(PgTenant.sameTenant(alice, bob)).toBe(false)
    expect(PgTenant.sameTenant(alice, otherApp)).toBe(false)
    expect(PgTenant.sameTenant(undefined, alice)).toBe(false)
    expect(PgTenant.sameTenant(alice, undefined)).toBe(false)
    expect(PgTenant.sameTenant(undefined, undefined)).toBe(false)

    expect(PgTenant.matches(alice, sameAlice)).toBe(true)
    expect(PgTenant.matches(alice, bob)).toBe(false)
    expect(PgTenant.matches(alice, undefined)).toBe(false)
    expect(PgTenant.matches(undefined, alice)).toBe(false)
    expect(PgTenant.matches(undefined, undefined)).toBe(true)
    expect(PgTenant.tenantKey(alice)).toBe("app-a\u0000alice")
  })

  test("exempts only global, static UI, auth entry and admin paths", () => {
    expect(PgTenant.isTenantExempt("GET", "/global/health")).toBe(true)
    expect(PgTenant.isTenantExempt("GET", "/doc")).toBe(true)
    expect(PgTenant.isTenantExempt("GET", "/site.webmanifest")).toBe(true)
    expect(PgTenant.isTenantExempt("GET", "/web-app-manifest-192x192.png")).toBe(true)
    expect(PgTenant.isTenantExempt("GET", "/web-app-manifest-512x512.png")).toBe(true)
    expect(PgTenant.isTenantExempt("PATCH", "/global/config")).toBe(true)
    expect(PgTenant.isTenantExempt("POST", "/global/dispose")).toBe(true)
    expect(PgTenant.isTenantExempt("POST", "/global/warmup")).toBe(true)
    expect(PgTenant.isTenantExempt("POST", "/global/upgrade")).toBe(true)
    expect(PgTenant.isTenantExempt("GET", "/control/status")).toBe(true)
    expect(PgTenant.isTenantExempt("POST", "/log")).toBe(true)
    expect(PgTenant.isTenantExempt("PUT", "/auth/github")).toBe(true)
    expect(PgTenant.isTenantExempt("DELETE", "/auth/github")).toBe(true)

    expect(PgTenant.isTenantExempt("GET", "/global/event")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/event")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/api/event")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/api/health")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/api/location")).toBe(false)
    expect(PgTenant.isTenantExempt("POST", "/auth/github")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/log")).toBe(false)
    expect(PgTenant.isTenantExempt("GET", "/instance/dispose")).toBe(false)
  })
})

describe("PgDdl", () => {
  const sql = PgDdl.generate({ completedAt: 1 })
  const dml = PgDdl.generateDml({ completedAt: 1 })

  test("covers all tables and 36 monthly partitions per partitioned table", () => {
    expect(PgDdl.TABLES).toHaveLength(21)
    expect(PgDdl.partitions({ months: 36 })).toHaveLength(180)
    expect(sql).toContain(`CREATE TABLE "public"."oc_session"`)
    expect(sql).toContain(`PARTITION BY RANGE (time_created)`)
    expect(sql).toContain(`PARTITION BY RANGE (time)`)
    expect(sql).toContain(`CREATE TABLE "public"."oc_event_2026_12" PARTITION OF "public"."oc_event" FOR VALUES FROM (1796054400000) TO (1798732800000);`)
    expect(sql).toContain(`CREATE TABLE "public"."oc_session_2029_11" PARTITION OF "public"."oc_session"`)
    expect(sql).toContain(`WHERE promoted_seq IS NOT NULL`)
    expect(sql).not.toContain("FOREIGN KEY")
    expect(sql).not.toContain("ON DELETE")
    expect(sql).not.toContain("jsonb")
    expect(sql).toContain(`INSERT INTO "public"."oc_data_migration"`)
    expect(sql.indexOf(`CREATE TABLE "public"."oc_project"`)).toBeLessThan(sql.indexOf(`INSERT INTO "public"."oc_data_migration"`))
    expect(sql).not.toContain("BEGIN;")
    expect(sql).not.toContain("COMMIT;")
    expect(dml).toContain(`INSERT INTO "public"."oc_data_migration" (name, time_completed) VALUES ('postgres_b2_v1', 1) ON CONFLICT (name) DO NOTHING;`)
    expect(sql).not.toContain("now()")
    expect(sql).not.toContain("CREATE SCHEMA")
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX[^\n]* DESC/)
  })

  test("satisfies rasesql comment, naming, and duplicate index rules", () => {
    const parents = [...sql.matchAll(/CREATE TABLE "public"\."([^"]+)" \((.*?)\n\)(?: PARTITION BY|;)/gs)]
    expect(parents).toHaveLength(PgDdl.TABLES.length)
    const columns = new Map(
      parents.map((match) => [
        match[1]!,
        match[2]!
          .split("\n")
          .map((line) => line.trim().replace(/,$/, ""))
          .filter((line) => line.length > 0 && !line.startsWith("CONSTRAINT") && !line.startsWith("--"))
          .map((line) => line.split(" ")[0]!),
      ]),
    )
    for (const [name, cols] of columns) {
      expect(sql).toContain(`COMMENT ON TABLE "public"."${name}" IS`)
      for (const column of cols) expect(sql).toContain(`COMMENT ON COLUMN "public"."${name}"."${column}" IS`)
    }
    expect(sql).not.toContain("ALTER INDEX")
    expect(sql).not.toContain(`COMMENT ON TABLE "public"."oc_session_2026_12"`)
    const primaryKeys = [...sql.matchAll(/CONSTRAINT (\w+) PRIMARY KEY/g)].map((match) => match[1]!)
    expect(primaryKeys.length).toBeGreaterThan(0)
    for (const constraint of primaryKeys) expect(constraint.startsWith("pk_")).toBe(true)
    const uniqueIndexes = [...sql.matchAll(/CREATE UNIQUE INDEX "([^"]+)"/g)].map((match) => match[1]!)
    expect(uniqueIndexes.length).toBeGreaterThan(0)
    for (const index of uniqueIndexes) expect(index.startsWith("uk_")).toBe(true)
    expect(sql).not.toContain(`"oc_session_input_pending_idx"`)
    expect(sql).not.toContain(`"oc_session_input_session_pending_delivery_seq_idx"`)
    expect(sql).not.toContain(`"oc_session_message_session_time_created_id_idx"`)
    const composites = [
      ...sql.matchAll(/PRIMARY KEY \(([^)]+)\)/g),
      ...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "[^"]+" \(([^)]+)\)/g),
    ]
    expect(composites.length).toBeGreaterThan(0)
    for (const match of composites) {
      expect(match[1]!.split(",").length).toBeLessThanOrEqual(4)
    }
  })

  test("omits privilege statements rejected by rasesql", () => {
    const pub = PgDdl.generate({ role: "app", completedAt: 1 })
    expect(pub).toContain(`CREATE TABLE "public"."oc_session"`)
    expect(pub).toContain(`CREATE TABLE "public"."oc_session_2026_12" PARTITION OF "public"."oc_session"`)
    expect(pub).not.toContain(`GRANT `)
  })
})
