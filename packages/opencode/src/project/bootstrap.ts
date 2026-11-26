import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Plugin } from "../plugin"
import * as Project from "./project"
import { InstanceState } from "@/effect/instance-state"
import { ShareNext } from "@/share/share-next"
import { Effect, Layer } from "effect"
import { Config } from "@/config/config"
import { Skill } from "@/skill"
import { ToolRegistry } from "@/tool/registry"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Service } from "./bootstrap-service"

export { Service } from "./bootstrap-service"
export type { Interface } from "./bootstrap-service"

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugin = yield* Plugin.Service
    const project = yield* Project.Service
    const shareNext = yield* ShareNext.Service
    const skill = yield* Skill.Service
    const registry = yield* ToolRegistry.Service
    const run = Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      yield* Effect.logInfo("bootstrapping", { directory: ctx.directory })
      yield* config.get()
      yield* plugin.init()
      yield* Effect.forEach(
        [shareNext, project],
        (s) => s.init().pipe(Effect.catchCause((cause) => Effect.logWarning("init failed", { cause }))),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withSpan("InstanceBootstrap.init"))
      // Skill discovery and the tool registry are otherwise deferred until the first prompt needs them,
      // which adds seconds of SKILL.md scanning and tool loading to that request. Warm both in the
      // background as soon as the directory is known; the per-directory cache makes this a no-op once
      // loaded and lets a prompt that arrives mid-load join the in-flight work instead of starting again.
      yield* preload(
        "skills",
        ctx.directory,
        skill.all().pipe(Effect.map((skills) => ({ count: skills.length, names: skills.map((s) => s.name).join(",") }))),
      )
      yield* preload(
        "tools",
        ctx.directory,
        registry.all().pipe(Effect.map((tools) => ({ count: tools.length, names: tools.map((t) => t.id).join(",") }))),
      )
    }).pipe(Effect.withSpan("InstanceBootstrap"))

    return Service.of({ run })

    function preload(name: string, directory: string, effect: Effect.Effect<Record<string, unknown>>) {
      return Effect.gen(function* () {
        const started = Date.now()
        const info = yield* effect
        yield* Effect.logInfo(`${name} preloaded`, { directory, ...info, duration: Date.now() - started })
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning(`${name} preload failed`, { directory, cause })),
        Effect.forkDetach,
      )
    }
  }),
)

export const defaultLayer: Layer.Layer<Service> = layer.pipe(
  Layer.provide([
    Config.defaultLayer,
    Plugin.defaultLayer,
    Project.defaultLayer,
    ShareNext.defaultLayer,
    Skill.defaultLayer,
    // AppLayer provides Ripgrep to its own services but not to InstanceLayer, so supply it here.
    ToolRegistry.defaultLayer.pipe(Layer.provide(Ripgrep.defaultLayer)),
  ]),
)

export const node = LayerNode.make(layer, [
  Config.node,
  Plugin.node,
  Project.node,
  ShareNext.node,
  Skill.node,
  ToolRegistry.node,
])

export * as InstanceBootstrap from "./bootstrap"
