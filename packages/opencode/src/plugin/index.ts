import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { ServerAuth } from "@/server/auth"
import { CodexAuthPlugin } from "./openai/codex"
import { Session } from "@/session/session"
import { NamedError } from "@opencode-ai/core/util/error"
import { CopilotAuthPlugin } from "./github-copilot/copilot"
import { gitlabAuthPlugin as GitlabAuthPlugin } from "opencode-gitlab-auth"
import { PoeAuthPlugin } from "opencode-poe-auth"
import { CloudflareAIGatewayAuthPlugin, CloudflareWorkersAuthPlugin } from "./cloudflare"
import { AzureAuthPlugin } from "./azure"
import { DigitalOceanAuthPlugin } from "./digitalocean"
import { XaiAuthPlugin } from "./xai"
import { SnowflakeCortexAuthPlugin } from "./snowflake-cortex"
import { Effect, Layer, Context, Option, Semaphore } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { PluginLoader } from "./loader"
import { parsePluginSpecifier, readPluginId, readV1Plugin, resolvePluginId } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstallationChannel } from "@opencode-ai/core/installation/version"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Database } from "@opencode-ai/core/database/database"
import { PgSharedCache } from "@opencode-ai/core/database/pg-shared-cache"
import { instanceID } from "@opencode-ai/core/runtime-id"
import { ConfigPlugin } from "@/config/plugin"
import type { InstanceContext } from "@/project/instance-context"
import path from "path"
import fsNode from "node:fs/promises"
import { fileURLToPath } from "node:url"

type State = {
  hooks: Hooks[]
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

export interface Interface {
  readonly trigger: <
    Name extends TriggerName,
    Input = Parameters<Required<Hooks>[Name]>[0],
    Output = Parameters<Required<Hooks>[Name]>[1],
  >(
    name: Name,
    input: Input,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

export function experimentalWebSocketsEnabled(input: { enabled: boolean; channel?: string }) {
  return input.enabled || ["local", "dev", "beta"].includes(input.channel ?? InstallationChannel)
}

// Built-in plugins that are directly imported (not installed from npm)
function internalPlugins(flags: RuntimeFlags.Info): PluginInstance[] {
  return [
    // Temporary rollout: pre-release builds use WebSockets by default; releases require explicit opt-in.
    (input) =>
      CodexAuthPlugin(input, {
        experimentalWebSockets: experimentalWebSocketsEnabled({ enabled: flags.experimentalWebSockets }),
      }),
    CopilotAuthPlugin,
    GitlabAuthPlugin,
    PoeAuthPlugin,
    CloudflareWorkersAuthPlugin,
    CloudflareAIGatewayAuthPlugin,
    AzureAuthPlugin,
    DigitalOceanAuthPlugin,
    SnowflakeCortexAuthPlugin,
    XaiAuthPlugin,
  ]
}

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const seen = new Set<unknown>()
  const result: PluginInstance[] = []

  for (const entry of Object.values(mod)) {
    if (seen.has(entry)) continue
    seen.add(entry)
    const plugin = getServerPlugin(entry)
    if (!plugin) throw new TypeError("Plugin export is not a function")
    result.push(plugin)
  }

  return result
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[]) {
  const plugin = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (plugin) {
    await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    hooks.push(await (plugin as PluginModule).server(input, load.options))
    return
  }

  for (const server of getLegacyPlugins(load.mod)) {
    hooks.push(await server(input, load.options))
  }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service
    const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
    const currentTenant = Effect.serviceOption(PgTenant.TenantContext)
    const refreshLock = Semaphore.makeUnsafe(1)
    const pgStates = new Map<string, { fingerprint: string; state: State; cleanup: Effect.Effect<void> }>()

    const buildState = Effect.fnUntraced(function* (ctx: InstanceContext) {
        const hooks: Hooks[] = []
        const bridge = yield* EffectBridge.make()

        function publishPluginError(message: string) {
          bridge.fork(events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() }))
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        const serverUrl = Server.url
        const client = createOpencodeClient({
          baseUrl: serverUrl?.toString() ?? "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          ...(serverUrl ? {} : { fetch: async (...args) => Server.Default().app.fetch(...args) }),
        })
        const cfg = yield* config.get()
        const input: PluginInput = {
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: {
            register(type: string, adapter: PluginWorkspaceAdapter) {
              registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter)
            },
          },
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          // @ts-expect-error
          $: typeof Bun === "undefined" ? undefined : Bun.$,
        }

        for (const plugin of flags.disableDefaultPlugins ? [] : internalPlugins(flags)) {
          const init = yield* Effect.tryPromise({
            try: () => plugin(input),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load internal plugin", { name: plugin.name, error })),
            Effect.option,
          )
          if (init._tag === "Some") hooks.push(init.value)
        }

        const plugins = flags.pure ? [] : (cfg.plugin_origins ?? [])
        if (flags.pure && cfg.plugin_origins?.length) {
        }
        if (plugins.length) yield* config.waitForDependencies()

        const loaded = yield* Effect.promise(() =>
          PluginLoader.loadExternal({
            items: plugins,
            kind: "server",
            report: {
              start(candidate) {
                console.log(`[Plugin] Loading external plugin: ${candidate.plan.spec}`)
              },
              missing(candidate, _retry, message) {
                console.log(`[Plugin] Plugin missing entrypoint: ${candidate.plan.spec} — ${message}`)
              },
              error(candidate, _retry, stage, error, resolved) {
                const spec = candidate.plan.spec
                const cause = error instanceof Error ? (error.cause ?? error) : error
                const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                console.error(`[Plugin] Plugin ${spec} failed at stage "${stage}": ${message}`)

                if (stage === "install") {
                  const parsed = parsePluginSpecifier(spec)
                  publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                  return
                }

                if (stage === "compatibility") {
                  publishPluginError(`Plugin ${spec} skipped: ${message}`)
                  return
                }

                if (stage === "entry") {
                  publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                  return
                }

                publishPluginError(`Failed to load plugin ${spec}: ${message}`)
              },
            },
          }),
        )
        for (const load of loaded) {
          if (!load) continue

          // Keep plugin execution sequential so hook registration and execution
          // order remains deterministic across plugin runs.
          const applied = yield* Effect.tryPromise({
            try: () => applyPlugin(load, input, hooks),
            catch: (err) => {
              const message = errorMessage(err)
              return message
            },
          }).pipe(
            Effect.tapError((error) => Effect.logError("failed to load plugin", { path: load.spec, error })),
            Effect.option,
          )
          if (applied._tag === "Some") {
            console.log(`[Plugin] External plugin loaded: ${load.spec}`)
          } else {
            console.error(`[Plugin] Failed to apply plugin: ${load.spec}`)
            // TODO: make proper events for this
            // events.publish(Session.Event.Error, {
            //   error: new NamedError.Unknown({
            //     message: `Failed to load plugin ${load.spec}: ${message}`,
            //   }).toObject(),
            // })
          }
        }

        // Notify plugins of current config
        for (const hook of hooks) {
          yield* Effect.tryPromise({
            try: () => Promise.resolve((hook as any).config?.(cfg)),
            catch: errorMessage,
          }).pipe(
            Effect.tapError((error) => Effect.logError("plugin config hook failed", { error })),
            Effect.ignore,
          )
        }

        const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
        const unsubscribe = yield* events.listen((event) => {
          if (!PgTenant.matches(tenant, event.tenant) || event.location?.directory !== ctx.directory) return Effect.void
          return Effect.sync(() => {
            for (const hook of hooks) {
              void hook["event"]?.({ event: { id: event.id, type: event.type, properties: event.data } as any })
            }
          })
        })
        const cleanup = Effect.gen(function* () {
          yield* unsubscribe
          yield* Effect.forEach(
            hooks,
            (hook) =>
              Effect.tryPromise({
                try: () => Promise.resolve(hook.dispose?.()),
                catch: errorMessage,
              }).pipe(
                Effect.tapError((error) => Effect.logError("plugin dispose hook failed", { error })),
                Effect.ignore,
              ),
            { discard: true },
          )
        })
        return { state: { hooks }, cleanup }
    })

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        const built = yield* buildState(ctx)
        yield* Effect.addFinalizer(() => built.cleanup)
        return built.state
      }),
    )

    type PluginPlan = {
      directory: string
      items: Array<{
        spec: string
        source: string
        scope: string
        pathStat: { path: string; type: string | null; size: string | null; mtimeNs: string | null } | null
      }>
    }

    const loadState = Effect.fnUntraced(function* () {
      const tenant = yield* currentTenant
      if (!database || database.storage !== "postgres" || Option.isNone(tenant)) {
        return yield* InstanceState.get(state)
      }
      const ctx = yield* InstanceState.context
      const cfg = yield* config.get()
      const origins = flags.pure ? [] : (cfg.plugin_origins ?? [])
      const items = yield* Effect.forEach(
        origins,
        (origin) =>
          Effect.promise(async () => {
            const spec = ConfigPlugin.pluginSpecifier(origin.spec)
            const pathStat = spec.startsWith("file://")
              ? await (async () => {
                  const filepath = fileURLToPath(spec)
                  const stat = await fsNode.lstat(filepath, { bigint: true }).catch(() => undefined)
                  return {
                    path: filepath,
                    type: stat ? (stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : "file") : null,
                    size: stat ? stat.size.toString() : null,
                    mtimeNs: stat ? stat.mtimeNs.toString() : null,
                  }
                })()
              : null
            return { spec, source: origin.source, scope: origin.scope, pathStat }
          }),
        { concurrency: 8 },
      )
      const key = JSON.stringify([path.resolve(ctx.directory), path.resolve(ctx.worktree)])
      const diskFingerprint = PgSharedCache.fingerprint({
        schema: 1,
        directory: path.resolve(ctx.directory),
        worktree: path.resolve(ctx.worktree),
        config: cfg,
        items,
      })
      const expected = yield* PgSharedCache.effectiveFingerprint(database, key, diskFingerprint)
      const plan = yield* PgSharedCache.getOrCompute<PluginPlan, never, never>(
        database,
        {
          namespace: "plugin.derived",
          cacheKey: key,
          scopeKey: key,
          fingerprint: expected,
          owner: instanceID(),
        },
        Effect.gen(function* () {
          return { directory: path.resolve(ctx.directory), items }
        }),
      )
      const cached = pgStates.get(key)
      if (cached && cached.fingerprint === expected) {
        return cached.state
      }
      return yield* refreshLock.withPermit(
        Effect.gen(function* () {
          const current = pgStates.get(key)
          if (current && current.fingerprint === expected) return current.state
          if (current) {
            yield* current.cleanup
            pgStates.delete(key)
          }
          const built = yield* buildState(ctx)
          pgStates.set(key, { fingerprint: expected, state: built.state, cleanup: built.cleanup })
          return built.state
        }),
      )
    })

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Input = Parameters<Required<Hooks>[Name]>[0],
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: Input, output: Output) {
      if (!name) return output
      const s = yield* loadState()
      for (const hook of s.hooks) {
        const fn = hook[name] as any
        if (!fn) continue
        yield* Effect.promise(async () => fn(input, output))
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      const s = yield* loadState()
      return s.hooks
    })

    const init = Effect.fn("Plugin.init")(function* () {
      yield* loadState()
    })

    return Service.of({ trigger, list, init })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EventV2Bridge.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

export const node = LayerNode.make(layer, [EventV2Bridge.node, Config.node, RuntimeFlags.node, Database.node])

export * as Plugin from "."
