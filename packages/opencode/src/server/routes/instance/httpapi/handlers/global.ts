import { Config } from "@/config/config"
import { GlobalBus, type GlobalEvent as GlobalBusEvent } from "@/bus/global"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { Database } from "@opencode-ai/core/database/database"
import { Installation } from "@/installation"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Effect, Option, Queue, Schema } from "effect"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as Sse from "effect/unstable/encoding/Sse"
import { RootHttpApi } from "../api"
import { GlobalUpgradeInput } from "../groups/global"
import { InvalidRequestError } from "../errors"
import { InstanceRef } from "@/effect/instance-ref"
import { Skill } from "@/skill"
import { PluginLoader } from "@/plugin/loader"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Warmup } from "@/project/warmup"
import path from "path"
import { stat } from "fs/promises"

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

// A warmup request only accepts an absolute `.opencode` directory; everything else is a
// caller bug, not a state we try to repair.
const validateWarmupPath = Effect.fnUntraced(function* (root: string) {
  if (!path.isAbsolute(root)) return "confpath must be an absolute path"
  if (path.basename(root) !== ".opencode") return "confpath must be a directory named .opencode"
  const info = yield* Effect.promise(() => stat(root).catch(() => undefined))
  if (!info) return "confpath does not exist"
  if (!info.isDirectory()) return "confpath is not a directory"
})

// A failed product build is reported in the response instead of failing the whole
// request, so a broken `.opencode` still tells the caller what did load.
function captureError(errors: { path: string; message: string }[], name: string) {
  return Effect.catch((error: unknown) =>
    Effect.sync(() => {
      errors.push({ path: name, message: error instanceof Error ? error.message : String(error) })
      return undefined
    }),
  )
}

function parseBody(body: string) {
  try {
    return JSON.parse(body || "{}") as unknown
  } catch {
    return undefined
  }
}

function eventResponse() {
  return Effect.gen(function* () {
    const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
    const events = Stream.callback<GlobalBusEvent>((queue) => {
      const handler = (event: GlobalBusEvent) => {
        if (!PgTenant.matches(tenant, event.tenant)) return
        Queue.offerUnsafe(queue, event)
      }
      return Effect.acquireRelease(
        Effect.sync(() => GlobalBus.on("event", handler)),
        () => Effect.sync(() => GlobalBus.off("event", handler)),
      )
    })
    const heartbeat = Stream.tick("10 seconds").pipe(
      Stream.drop(1),
      Stream.map(() => ({ payload: { id: EventV2.ID.create(), type: "server.heartbeat", properties: {} } })),
    )

    return HttpServerResponse.stream(
      Stream.make({ payload: { id: EventV2.ID.create(), type: "server.connected", properties: {} } }).pipe(
        Stream.concat(events.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }))),
        Stream.map(eventData),
        Stream.pipeThroughChannel(Sse.encode()),
        Stream.encodeText,
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  })
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service
    const skill = yield* Skill.Service
    const installation = yield* Installation.Service
    const bridge = yield* EffectBridge.make()
    const database = yield* Database.Service

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion, storage: database.storage }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      return yield* eventResponse()
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      return yield* config.getGlobal()
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      const result = yield* config.updateGlobal(ctx.payload)
      if (result.changed) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return {
          status: 400,
          body: { success: false as const, error: "Unknown installation method" },
        }
      }
      const target = ctx.payload.target || (yield* installation.latest(method))
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ status: 200, body: { success: true as const, version: target } }),
        Effect.catch((err) =>
          Effect.succeed({
            status: 500,
            body: {
              success: false as const,
              error: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
      )
      if (!result.body.success) return result
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return result
    })

    const upgradeRaw = Effect.fn("GlobalHttpApi.upgradeRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const json = parseBody(body)
      if (json === undefined) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const payload = yield* Schema.decodeUnknownEffect(GlobalUpgradeInput)(json).pipe(
        Effect.map((payload) => ({ valid: true as const, payload })),
        Effect.catch(() => Effect.succeed({ valid: false as const })),
      )
      if (!payload.valid) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const result = yield* upgrade({ payload: payload.payload })
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
    })

    const warmup = Effect.fn("GlobalHttpApi.warmup")(function* (req: { query: { confpath: string } }) {
      const root = req.query.confpath
      const invalid = yield* validateWarmupPath(root)
      if (invalid) return yield* new InvalidRequestError({ message: invalid })

      yield* Effect.logInfo("[warmup] request", { root })
      const started = Date.now()
      const products = yield* Warmup.singleflight(root, () =>
        Warmup.build(
          Effect.gen(function* () {
            Warmup.enter(root)
            const instance = Warmup.context(root)
            const errors: { path: string; message: string }[] = []

            const conf = yield* config
              .get()
              .pipe(Effect.provideService(InstanceRef, instance), captureError(errors, "config"))

            // Load plugin modules here so every directory instance under this root only
            // calls the plugin factory instead of reading, transpiling, and evaluating
            // the file again. Hooks stay per-directory because each still runs
            // `plugin(input)` with its own context.
            const pluginOrigins = conf?.plugin_origins ?? []
            if (!flags.pure && pluginOrigins.length > 0) {
              const pluginStarted = Date.now()
              yield* Effect.promise(() => PluginLoader.preload({ items: pluginOrigins, kind: "server" })).pipe(
                captureError(errors, "plugins"),
              )
              yield* Effect.logInfo("[warmup] plugins preloaded", {
                root,
                count: pluginOrigins.length,
                duration: Date.now() - pluginStarted,
              })
            }

            const skills = yield* skill
              .all()
              .pipe(Effect.provideService(InstanceRef, instance), captureError(errors, "skills"))

            const directories = yield* config
              .directories()
              .pipe(Effect.provideService(InstanceRef, instance))
              .pipe(Effect.catch(() => Effect.succeed([] as string[])))

            return {
              root,
              counts: { skills: skills?.length ?? 0, configDirectories: directories.length },
              errors,
            }
          }),
        ),
      )

      const result = { ...products, duration: Date.now() - started }
      yield* Effect.logInfo("[warmup] done", {
        root,
        skills: result.counts.skills,
        configDirectories: result.counts.configDirectories,
        duration: result.duration,
        errors: result.errors.length,
      })
      return result
    })

    return handlers
      .handle("health", health)
      .handleRaw("event", event)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("dispose", dispose)
      .handleRaw("upgrade", upgradeRaw)
      .handle("warmup", warmup)
  }),
)
