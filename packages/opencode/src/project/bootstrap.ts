import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Plugin } from "../plugin"
import * as Project from "./project"
import { InstanceState } from "@/effect/instance-state"
import { ShareNext } from "@/share/share-next"
import { Effect, Layer } from "effect"
import { Config } from "@/config/config"
import { Skill } from "@/skill"
import { ToolRegistry } from "@/tool/registry"
import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import { MCP } from "@/mcp"
import { Provider } from "@/provider/provider"
import { Instruction } from "@/session/instruction"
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
    const agent = yield* Agent.Service
    const command = yield* Command.Service
    const mcp = yield* MCP.Service
    const provider = yield* Provider.Service
    const instruction = yield* Instruction.Service
    const run = Effect.gen(function* () {
      const started = Date.now()
      const ctx = yield* InstanceState.context
      yield* Effect.logInfo("bootstrapping", { directory: ctx.directory })
      // Plugin discovery re-reads config internally, so run both concurrently.
      yield* Effect.forEach(
        [
          ["config", config.get()],
          ["plugin", plugin.init()],
        ] as const,
        ([name, effect]) =>
          Effect.gen(function* () {
            const at = Date.now()
            yield* effect
            yield* Effect.logInfo(`[bootstrap] ${name} ready`, { directory: ctx.directory, duration: Date.now() - at })
          }),
        { concurrency: "unbounded", discard: true },
      )
      yield* Effect.logInfo("[bootstrap] dependencies ready", { directory: ctx.directory, duration: Date.now() - started })
      yield* Effect.forEach(
        [shareNext, project],
        (s) => s.init().pipe(Effect.catchCause((cause) => Effect.logWarning("init failed", { cause }))),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withSpan("InstanceBootstrap.init"))
      yield* Effect.logInfo("bootstrap ready", { directory: ctx.directory, duration: Date.now() - started })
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
      // The remaining state a prompt would otherwise initialize: agent definitions,
      // the default provider model plus its SDK, MCP servers, commands and
      // instruction files (AGENTS.md / CLAUDE.md).
      yield* preload(
        "agents",
        ctx.directory,
        agent.list().pipe(Effect.map((list) => ({ count: list.length, names: list.map((a) => a.name).join(",") }))),
      )
      yield* preload(
        "provider",
        ctx.directory,
        Effect.gen(function* () {
          const picked = yield* provider.defaultModel()
          const model = yield* provider.getModel(picked.providerID, picked.modelID)
          yield* provider.getLanguage(model)
          return { providerID: picked.providerID, modelID: picked.modelID }
        }),
      )
      yield* preload(
        "mcp",
        ctx.directory,
        mcp.status().pipe(Effect.map((status) => ({ servers: Object.keys(status).join(",") }))),
      )
      yield* preload("commands", ctx.directory, command.list().pipe(Effect.map((list) => ({ count: list.length }))))
      yield* preload(
        "instructions",
        ctx.directory,
        instruction.system().pipe(Effect.map((files) => ({ count: files.length }))),
      )
    }).pipe(Effect.withSpan("InstanceBootstrap"))

    return Service.of({ run })

    function preload(name: string, directory: string, effect: Effect.Effect<Record<string, unknown>, unknown>) {
      return Effect.gen(function* () {
        const started = Date.now()
        yield* Effect.logInfo(`[preload] ${name} started`, { directory })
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
    Agent.defaultLayer,
    Command.defaultLayer,
    MCP.defaultLayer,
    Provider.defaultLayer,
    Instruction.defaultLayer,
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
  Agent.node,
  Command.node,
  MCP.node,
  Provider.node,
  Instruction.node,
  ToolRegistry.node,
])

export * as InstanceBootstrap from "./bootstrap"
