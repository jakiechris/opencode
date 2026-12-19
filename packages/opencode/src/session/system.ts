import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Layer, Option } from "effect"

import { InstanceState } from "@/effect/instance-state"

import PROMPT_ANTHROPIC from "./prompt/anthropic.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_BEAST from "./prompt/beast.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap, locationKey } from "@opencode-ai/core/location-layer"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Reference } from "@opencode-ai/core/reference"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { SessionV1 } from "@opencode-ai/core/v1/session"

export function provider(model: Provider.Model, profile?: SessionV1.PromptProfile) {
  // slim and slim-cn inject no base prompt of their own: the agent's prompt (when set)
  // is the whole persona, and the remaining slim segments (env, rules, skills, MCP) are
  // assembled from the actual session state.
  if (profile === "slim" || profile === "slim-cn") return []
  if (model.api.id.includes("gpt-4") || model.api.id.includes("o1") || model.api.id.includes("o3"))
    return [PROMPT_BEAST]
  if (model.api.id.includes("gpt")) {
    if (model.api.id.includes("codex")) {
      return [PROMPT_CODEX]
    }
    return [PROMPT_GPT]
  }
  if (model.api.id.includes("gemini-")) return [PROMPT_GEMINI]
  if (model.api.id.includes("claude")) return [PROMPT_ANTHROPIC]
  if (model.api.id.toLowerCase().includes("trinity")) return [PROMPT_TRINITY]
  if (model.api.id.toLowerCase().includes("kimi")) return [PROMPT_KIMI]
  return [PROMPT_DEFAULT]
}

export interface Interface {
  readonly environment: (model: Provider.Model, profile?: SessionV1.PromptProfile) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info, profile?: SessionV1.PromptProfile) => Effect.Effect<string | undefined>
  readonly mcp: (
    agent: Agent.Info,
    permission?: PermissionV1.Ruleset,
    profile?: SessionV1.PromptProfile,
  ) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap
    const fs = yield* FSUtil.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (
        model: Provider.Model,
        profile?: SessionV1.PromptProfile,
      ) {
        const ctx = yield* InstanceState.context
        const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
        const listed = yield* Effect.gen(function* () {
          const reference = yield* Reference.Service
          return (yield* reference.list()).filter((item) => item.description !== undefined)
        }).pipe(
          Effect.provide(
            locations.get(locationKey(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }), tenant)),
          ),
        )
        // A git-sourced reference is registered before its clone finishes and stays
        // registered when the clone fails, so its cache path can be advertised as a
        // readable directory that does not exist. Only offer what is on disk.
        const present = yield* Effect.forEach(listed, (item) => fs.existsSafe(item.path), {
          concurrency: "unbounded",
        })
        const references = listed.filter((_, index) => present[index])
        if (profile === "slim" || profile === "slim-cn") {
          const zh = profile === "slim-cn"
          const date = new Date().toISOString().slice(0, 10)
          // The model ID is already known to the API side, so slim drops it.
          const env = zh
            ? [
                `环境：工作目录=${ctx.directory}`,
                ...(ctx.worktree === ctx.directory ? [] : [`根目录=${ctx.worktree}`]),
                `git=${ctx.project.vcs === "git" ? "是" : "否"}`,
                `系统=${process.platform}`,
                `日期=${date}`,
              ].join(" ")
            : [
                `env: cwd=${ctx.directory}`,
                ...(ctx.worktree === ctx.directory ? [] : [`root=${ctx.worktree}`]),
                `git=${ctx.project.vcs === "git" ? "yes" : "no"}`,
                `os=${process.platform}`,
                `date=${date}`,
              ].join(" ")
          return [
            env,
            ...(references.length === 0
              ? []
              : [
                  [
                    zh ? "参考资料（额外可读目录）：" : "References (extra readable directories):",
                    ...references
                      .toSorted((a, b) => a.name.localeCompare(b.name))
                      .map(
                        (reference) =>
                          `- ${reference.name}: ${reference.path}` +
                          (reference.description === undefined ? "" : ` - ${reference.description}`),
                      ),
                  ].join("\n"),
                ]),
          ]
        }
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `  Today's date: ${new Date().toDateString()}`,
            `</env>`,
          ].join("\n"),
          references.length === 0
            ? undefined
            : [
                "Project references provide additional directories that can be accessed when relevant.",
                "<available_references>",
                ...references
                  .toSorted((a, b) => a.name.localeCompare(b.name))
                  .flatMap((reference) => [
                    "  <reference>",
                    `    <name>${reference.name}</name>`,
                    `    <path>${reference.path}</path>`,
                    ...(reference.description === undefined
                      ? []
                      : [`    <description>${reference.description}</description>`]),
                    "  </reference>",
                  ]),
                "</available_references>",
              ].join("\n"),
        ].filter((part): part is string => part !== undefined)
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info, profile?: SessionV1.PromptProfile) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return

        const list = yield* skill.available(agent)

        if (profile === "slim" || profile === "slim-cn") {
          const described = list.filter((item): item is typeof item & { description: string } => !!item.description)
          if (described.length === 0) return
          return [
            profile === "slim-cn"
              ? "技能（完整列表；需要时用 skill 工具按名称加载，不要再搜索）："
              : "Skills (complete list; load one with the skill tool by name, do not search for more):",
            ...described
              .toSorted((a, b) => a.name.localeCompare(b.name))
              // The location lets the model read SKILL.md, scripts, and references
              // directly; without it a slim session can trigger a skill but cannot
              // find anything the skill ships alongside it.
              .map((item) => `- ${item.name}: ${item.description} (${item.location})`),
          ].join("\n")
        }

        return [
          "Skills provide specialized instructions and workflows for specific tasks.",
          "Use the skill tool to load a skill when a task matches its description.",
          // the agents seem to ingest the information about skills a bit better if we present a more verbose
          // version of them here and a less verbose version in tool description, rather than vice versa.
          Skill.fmt(list, { verbose: true }),
        ].join("\n")
      }),

      mcp: Effect.fn("SystemPrompt.mcp")(function* (
        agent: Agent.Info,
        permission?: PermissionV1.Ruleset,
        profile?: SessionV1.PromptProfile,
      ) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) => item.tools.length === 0 || Permission.disabled(item.tools, ruleset).size < item.tools.length,
        )
        if (instructions.length === 0) return

        if (profile === "slim" || profile === "slim-cn")
          return [
            "<mcp_instructions>",
            ...instructions.flatMap((item) => [
              `<server name="${item.name}">`,
              item.instructions,
              "</server>",
            ]),
            "</mcp_instructions>",
          ].join("\n")

        return [
          "<mcp_instructions>",
          ...instructions.flatMap((item) => [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ]),
          "</mcp_instructions>",
        ].join("\n")
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Skill.defaultLayer),
  Layer.provide(MCP.defaultLayer),
  Layer.provide(LocationServiceMap.layer),
  Layer.provide(FSUtil.defaultLayer),
)

const locationServiceMapNode = LayerNode.make(LocationServiceMap.layer, [])

export const node = LayerNode.make(layer, [Skill.node, MCP.node, locationServiceMapNode, FSUtil.node])

export * as SystemPrompt from "./system"
