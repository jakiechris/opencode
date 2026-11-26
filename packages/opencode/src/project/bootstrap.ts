import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Plugin } from "../plugin"
import * as Project from "./project"
import { InstanceState } from "@/effect/instance-state"
import { ShareNext } from "@/share/share-next"
import { Effect, Layer } from "effect"
import { Config } from "@/config/config"
import { Skill } from "@/skill"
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
      // Skill discovery is otherwise deferred until the first prompt builds the Agent state, which can
      // add seconds of SKILL.md scanning to that request. Warm it in the background as soon as the
      // directory is known; the per-directory cache makes this a no-op once loaded and lets a prompt
      // that arrives mid-scan join the in-flight load instead of starting another.
      yield* Effect.gen(function* () {
        const started = Date.now()
        const skills = yield* skill.all()
        yield* Effect.logInfo("skills preloaded", {
          directory: ctx.directory,
          count: skills.length,
          names: skills.map((s) => s.name).join(","),
          duration: Date.now() - started,
        })
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("skill preload failed", { directory: ctx.directory, cause })),
        Effect.forkDetach,
      )
    }).pipe(Effect.withSpan("InstanceBootstrap"))

    return Service.of({ run })
  }),
)

export const defaultLayer: Layer.Layer<Service> = layer.pipe(
  Layer.provide([
    Config.defaultLayer,
    Plugin.defaultLayer,
    Project.defaultLayer,
    ShareNext.defaultLayer,
    Skill.defaultLayer,
  ]),
)

export const node = LayerNode.make(layer, [
  Config.node,
  Plugin.node,
  Project.node,
  ShareNext.node,
  Skill.node,
])

export * as InstanceBootstrap from "./bootstrap"
