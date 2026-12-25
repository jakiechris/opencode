import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/layer-node-platform"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Effect, Layer, Context, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { Global } from "@opencode-ai/core/global"
import type { MessageV2 } from "./message-v2"
import type { MessageID } from "./schema"
import fsNode from "node:fs/promises"
import { Database } from "@opencode-ai/core/database/database"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { PgSharedCache } from "@opencode-ai/core/database/pg-shared-cache"
import { instanceID } from "@opencode-ai/core/runtime-id"

function extract(messages: SessionV1.WithParts[]) {
  const paths = new Set<string>()
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === "tool" && part.tool === "read" && part.state.status === "completed") {
        if (part.state.time.compacted) continue
        const loaded = part.state.metadata?.loaded
        if (!loaded || !Array.isArray(loaded)) continue
        for (const p of loaded) {
          if (typeof p === "string") paths.add(p)
        }
      }
    }
  }
  return paths
}

export interface Interface {
  readonly clear: (messageID: MessageID) => Effect.Effect<void>
  readonly systemPaths: () => Effect.Effect<Set<string>, FSUtil.Error>
  readonly system: (profile?: SessionV1.PromptProfile) => Effect.Effect<string[], FSUtil.Error>
  readonly find: (dir: string) => Effect.Effect<string | undefined, FSUtil.Error>
  readonly resolve: (
    messages: SessionV1.WithParts[],
    filepath: string,
    messageID: MessageID,
    profile?: SessionV1.PromptProfile,
  ) => Effect.Effect<{ filepath: string; content: string }[], FSUtil.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Instruction") {}

export const layer: Layer.Layer<
  Service,
  never,
  FSUtil.Service | Config.Service | Global.Service | HttpClient.HttpClient | RuntimeFlags.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const cfg = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const http = HttpClient.filterStatusOk(withTransientReadRetry(yield* HttpClient.HttpClient))
    const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
    const currentTenant = Effect.serviceOption(PgTenant.TenantContext)
    const globalFiles = [
      path.join(global.config, "AGENTS.md"),
      ...(!flags.disableClaudeCodePrompt ? [path.join(global.home, ".claude", "CLAUDE.md")] : []),
    ]
    const instructionFiles = [
      "AGENTS.md",
      ".opencode/AGENTS.md",
      ...(!flags.disableClaudeCodePrompt ? ["CLAUDE.md"] : []),
      "CONTEXT.md", // deprecated
    ]

    const state = yield* InstanceState.make(
      Effect.fn("Instruction.state")(() =>
        Effect.succeed({
          // Track which instruction files have already been attached for a given assistant message.
          claims: new Map<MessageID, Set<string>>(),
        }),
      ),
    )

    const relative = Effect.fnUntraced(function* (instruction: string) {
      const ctx = yield* InstanceState.context
      if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
        return yield* fs
          .globUp(instruction, ctx.directory, ctx.worktree)
          .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      }
      return yield* fs
        .globUp(instruction, global.config, global.config)
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
    })

    const read = Effect.fnUntraced(function* (filepath: string) {
      return yield* fs.readFileString(filepath).pipe(Effect.catch(() => Effect.succeed("")))
    })

    const fetch = Effect.fnUntraced(function* (url: string) {
      const res = yield* http.execute(HttpClientRequest.get(url)).pipe(
        Effect.timeout(5000),
        Effect.catch(() => Effect.succeed(null)),
      )
      if (!res) return ""
      const body = yield* res.arrayBuffer.pipe(Effect.catch(() => Effect.succeed(new ArrayBuffer(0))))
      return new TextDecoder().decode(body)
    })

    const provider =
      Effect.gen(function* () {
        const tenant = yield* currentTenant
        if (!database || database.storage !== "postgres" || Option.isNone(tenant)) return null
        return database
      })

    const fileStat = (filepath: string) =>
      Effect.promise(async () => {
        const stat = await fsNode.lstat(filepath, { bigint: true }).catch(() => undefined)
        return {
          path: filepath,
          type: stat ? (stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "file") : null,
          size: stat ? stat.size.toString() : null,
          mtimeNs: stat ? stat.mtimeNs.toString() : null,
        }
      })

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      const db = yield* provider
      if (!db) return yield* read(filepath)
      const stat = yield* fileStat(filepath)
      const diskFingerprint = PgSharedCache.fingerprint({ schema: 1, file: stat })
      const key = `instruction.file:${path.resolve(filepath)}`
      const expected = yield* PgSharedCache.effectiveFingerprint(db, key, diskFingerprint)
      return yield* PgSharedCache.getOrCompute<string, never, never>(
        db,
        {
          namespace: "instruction.file",
          cacheKey: key,
          scopeKey: key,
          fingerprint: expected,
          owner: instanceID(),
        },
        Effect.gen(function* () {
          const content = yield* read(filepath)
          return content
        }),
      )
    })

    const clear = Effect.fn("Instruction.clear")(function* (messageID: MessageID) {
      const s = yield* InstanceState.get(state)
      s.claims.delete(messageID)
    })

    const systemPaths = Effect.fn("Instruction.systemPaths")(function* () {
      const config = yield* cfg.get()
      const ctx = yield* InstanceState.context
      const paths = new Set<string>()

      for (const file of globalFiles) {
        if (yield* fs.existsSafe(file)) {
          paths.add(path.resolve(file))
          break
        }
      }

      // The first project-level match wins so we don't stack AGENTS.md/CLAUDE.md from every ancestor.
      if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
        for (const file of instructionFiles) {
          const matches = yield* fs
            .findUp(file, ctx.directory, ctx.worktree)
            .pipe(Effect.catch(() => Effect.succeed([])))
          if (matches.length > 0) {
            matches.forEach((item) => paths.add(path.resolve(item)))
            break
          }
        }
      }

      if (config.instructions) {
        for (const raw of config.instructions) {
          if (raw.startsWith("https://") || raw.startsWith("http://")) continue
          const instruction = raw.startsWith("~/") ? path.join(global.home, raw.slice(2)) : raw
          const matches = yield* (
            path.isAbsolute(instruction)
              ? fs.glob(path.basename(instruction), {
                  cwd: path.dirname(instruction),
                  absolute: true,
                  include: "file",
                })
              : relative(instruction)
          ).pipe(Effect.catch(() => Effect.succeed([] as string[])))
          matches.forEach((item) => paths.add(path.resolve(item)))
        }
      }

      return paths
    })

    const system = Effect.fn("Instruction.system")(function* (profile?: SessionV1.PromptProfile) {
      const config = yield* cfg.get()
      const ctx = yield* InstanceState.context
      const paths = Array.from(yield* systemPaths()).sort()
      const urls = (config.instructions ?? []).filter(
        (item) => item.startsWith("https://") || item.startsWith("http://"),
      )
      const zh = profile === "slim-cn"

      const db = yield* provider
      const loaded = yield* (() => {
        if (!db) {
          return Effect.gen(function* () {
            const files = yield* Effect.forEach(paths, read, { concurrency: 8 })
            const remote = yield* Effect.forEach(urls, fetch, { concurrency: 4 })
            return {
              items: [
                ...paths.map((filepath, index) => ({ kind: "file" as const, source: filepath, content: files[index] })),
                ...urls.map((url, index) => ({ kind: "url" as const, source: url, content: remote[index] })),
              ],
            }
          })
        }
        return Effect.gen(function* () {
          const key = JSON.stringify([path.resolve(ctx.directory), path.resolve(ctx.worktree), profile ?? "full"])
          const stats = yield* Effect.forEach(paths, fileStat, { concurrency: 8 })
          const diskFingerprint = PgSharedCache.fingerprint({
            schema: 1,
            directory: path.resolve(ctx.directory),
            worktree: path.resolve(ctx.worktree),
            profile: profile ?? "full",
            instructions: config.instructions ?? [],
            files: stats,
            urls,
          })
          const expected = yield* PgSharedCache.effectiveFingerprint(db, key, diskFingerprint)
          return yield* PgSharedCache.getOrCompute<{
            items: { kind: "file" | "url"; source: string; content: string }[]
          }, never, never>(
            db,
            {
              namespace: "instruction.derived",
              cacheKey: key,
              scopeKey: key,
              fingerprint: expected,
              owner: instanceID(),
            },
            Effect.gen(function* () {
              const files = yield* Effect.forEach(paths, read, { concurrency: 8 })
              const remote = yield* Effect.forEach(urls, fetch, { concurrency: 4 })
              const items = [
                ...paths.map((filepath, index) => ({ kind: "file" as const, source: filepath, content: files[index] })),
                ...urls.map((url, index) => ({ kind: "url" as const, source: url, content: remote[index] })),
              ]
              return { items }
            }),
          )
        })
      })()

      return loaded.items.flatMap((item) => {
        if (!item.content) return []
        if (item.kind === "file") {
          if (profile === "slim" || profile === "slim-cn") {
            return [zh ? `规则（来自：${item.source}）\n${item.content}` : `Rules from: ${item.source}\n${item.content}`]
          }
          return [`Instructions from: ${item.source}\n${item.content}`]
        }
        if (profile === "slim" || profile === "slim-cn") {
          return [zh ? `规则（来自：${item.source}）\n${item.content}` : `Rules from: ${item.source}\n${item.content}`]
        }
        return [`Instructions from: ${item.source}\n${item.content}`]
      })
    })

    const find = Effect.fn("Instruction.find")(function* (dir: string) {
      for (const file of instructionFiles) {
        const filepath = path.resolve(path.join(dir, file))
        if (yield* fs.existsSafe(filepath)) return filepath
      }
      return undefined
    })

    const resolve = Effect.fn("Instruction.resolve")(function* (
      messages: SessionV1.WithParts[],
      filepath: string,
      messageID: MessageID,
      profile?: SessionV1.PromptProfile,
    ) {
      const sys = yield* systemPaths()
      const already = extract(messages)
      const results: { filepath: string; content: string }[] = []
      const s = yield* InstanceState.get(state)
      const root = path.resolve(yield* InstanceState.directory)

      const target = path.resolve(filepath)
      let current = path.dirname(target)
      // Walk upward from the file being read and attach nearby instruction files once per
      // message. Files already in the system prompt are skipped for every profile now that
      // slim inlines them too.
      while (current.startsWith(root) && current !== root) {
        const found = yield* find(current)
        if (!found || found === target || sys.has(found) || already.has(found)) {
          if (current === root) break
          current = path.dirname(current)
          continue
        }

        let set = s.claims.get(messageID)
        if (!set) {
          set = new Set()
          s.claims.set(messageID, set)
        }
        if (set.has(found)) {
          if (current === root) break
          current = path.dirname(current)
          continue
        }

        set.add(found)
        const content = yield* loadFile(found)
        if (content) {
          results.push({
            filepath: found,
            content:
              profile === "slim-cn"
                ? `说明（来自：${found}）\n${content}`
                : `Instructions from: ${found}\n${content}`,
          })
        }

        if (current === root) break
        current = path.dirname(current)
      }

      return results
    })

    return Service.of({ clear, systemPaths, system, find, resolve })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(Global.layer),
  Layer.provide(FSUtil.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

export function loaded(messages: SessionV1.WithParts[]) {
  return extract(messages)
}

export const node = LayerNode.make(layer, [
  Config.node,
  FSUtil.node,
  Global.node,
  RuntimeFlags.node,
  httpClient,
  Database.node,
])

export * as Instruction from "./instruction"
