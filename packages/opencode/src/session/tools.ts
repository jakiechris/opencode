import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { ShellID } from "@/tool/shell/id"
import { LogBody } from "@opencode-ai/core/observability/body"

import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import { Cause, Effect, Exit } from "effect"
import { MessageV2 } from "./message-v2"
import { Session } from "./session"
import { SessionProcessor } from "./processor"
import { PartID } from "./schema"
import { EffectBridge } from "@/effect/bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { isRecord } from "@/util/record"
import { errorData, errorMessage } from "@/util/error"

const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
  bypassAgentCheck: boolean
  messages: SessionV1.WithParts[]
  promptOps: TaskPromptOps
}) {
  const tools: Record<string, AITool> = {}
  const zh = input.session.promptProfile === "slim-cn"
  const run = yield* EffectBridge.make()
  const plugin = yield* Plugin.Service
  const permission = yield* Permission.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const truncate = yield* Truncate.Service

  const context = (args: Record<string, unknown>, options: ToolExecutionOptions): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: { model: input.model, bypassAgentCheck: input.bypassAgentCheck, promptOps: input.promptOps },
    agent: input.agent.name,
    messages: input.messages,
    sessionMetadata: input.session.metadata,
    promptProfile: input.session.promptProfile,
    metadata: (val) =>
      input.processor.updateToolCall(options.toolCallId, (match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args,
            time: { start: Date.now() },
          },
        }
      }),
    ask: (req) =>
      permission
        .ask({
          ...req,
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          ruleset: Permission.merge(input.agent.permission, input.session.permission ?? []),
        })
        .pipe(Effect.orDie),
  })

  const withAttachments = <M extends Record<string, any>>(ctx: Tool.Context, result: Tool.ExecuteResult<M>) => ({
    ...result,
    attachments: result.attachments?.map((attachment) => ({
      ...attachment,
      id: PartID.ascending(),
      sessionID: ctx.sessionID,
      messageID: input.processor.message.id,
    })),
  })

  for (const item of yield* registry.tools({
    modelID: ModelV2.ID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
    promptProfile: input.session.promptProfile,
  })) {
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item, input.session.promptProfile))
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(args, options)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, sessionMetadata: ctx.sessionMetadata },
              { args },
            )
            const pluginResult = Tool.pluginResult(args)
            // A plugin can replace a tool result via `metagagu`. The tool never runs in
            // that case, so this is the only trace of the call, and it is labelled as a
            // plugin execution rather than a builtin one.
            if (pluginResult) {
              yield* Effect.logInfo(`[→ tool] ${item.id}`, {
                kind: "plugin",
                intercepted: true,
                args: LogBody.clampBody(JSON.stringify(args)),
              })
            } else if (item.id !== ShellID.ToolID) {
              // bash logs its own command/output with exit details inside the shell tool
              yield* Effect.logInfo(`[→ tool] ${item.id}`, {
                kind: "builtin",
                args: LogBody.clampBody(JSON.stringify(args)),
              })
            }
            const result = yield* (pluginResult ? Effect.succeed(pluginResult) : item.execute(args, ctx))
            const output = withAttachments(ctx, result)
            if (pluginResult) {
              yield* Effect.logInfo(`[← tool] ${item.id}`, {
                kind: "plugin",
                intercepted: true,
                output: output.output ? LogBody.clampBody(output.output) : "",
              })
            } else if (item.id !== ShellID.ToolID) {
              yield* Effect.logInfo(`[← tool] ${item.id}`, {
                kind: "builtin",
                output: output.output ? LogBody.clampBody(output.output) : "",
              })
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: item.id,
                sessionID: ctx.sessionID,
                callID: ctx.callID,
                args,
                sessionMetadata: ctx.sessionMetadata,
              },
              output,
            )
            if (options.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(options.toolCallId, output)
            }
            return output
          }).pipe(logToolFailure(item.id, "builtin", args)),
        )
      },
    })
  }

  const hasMcpResourceServer = Object.values(yield* mcp.clients()).some(
    (client) => !!client.getServerCapabilities()?.resources,
  )
  if (hasMcpResourceServer) {
    tools[MCP_RESOURCE_TOOLS.list] = tool({
      description: zh
        ? "列出已连接 MCP 服务器提供的资源。资源提供文件、数据库结构或应用特定信息等上下文。"
        : "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: zh
                ? "可选的 MCP 服务器名称。省略时列出所有已连接服务器的资源。"
                : "Optional MCP server name. When omitted, lists resources from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(toRecord(args), opts)
            yield* plugin.trigger(
              "tool.execute.before",
              {
                tool: MCP_RESOURCE_TOOLS.list,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                sessionMetadata: ctx.sessionMetadata,
              },
              { args },
            )
            const pluginResult = Tool.pluginResult(args)
            if (pluginResult) {
              yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.list}`, {
                kind: "plugin",
                intercepted: true,
                args: LogBody.clampBody(JSON.stringify(args)),
              })
              yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.list}`, {
                kind: "plugin",
                intercepted: true,
                output: pluginResult.output ? LogBody.clampBody(pluginResult.output) : "",
              })
              const output = withAttachments(ctx, pluginResult)
              yield* plugin.trigger(
                "tool.execute.after",
                {
                  tool: MCP_RESOURCE_TOOLS.list,
                  sessionID: ctx.sessionID,
                  callID: opts.toolCallId,
                  args,
                  sessionMetadata: ctx.sessionMetadata,
                },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }
            const parsed = parseListMcpResourcesArgs(args)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.list}`, {
              kind: "mcp.resource",
              args: LogBody.clampBody(JSON.stringify(args)),
            })
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const resources = Object.values(yield* mcp.resources(parsed.server))
            const filtered = resources
              .filter((resource) => !parsed.server || resource.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uri).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uri,
                ),
              )
            const content = JSON.stringify({ resources: filtered.map(formatMcpResource) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.list}`, {
              kind: "mcp.resource",
              output: LogBody.clampBody(truncated.content),
            })
            const output = {
              title: parsed.server ? `MCP resources: ${parsed.server}` : "MCP resources",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: MCP_RESOURCE_TOOLS.list,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                args,
                sessionMetadata: ctx.sessionMetadata,
              },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }).pipe(logToolFailure(MCP_RESOURCE_TOOLS.list, "mcp.resource", args)),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.listTemplates] = tool({
      description: zh
        ? "列出已连接 MCP 服务器提供的资源模板。资源模板是参数化资源，填好 URI 模板后即可读取。"
        : "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: zh
                ? "可选的 MCP 服务器名称。省略时列出所有已连接服务器的资源模板。"
                : "Optional MCP server name. When omitted, lists resource templates from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(toRecord(args), opts)
            yield* plugin.trigger(
              "tool.execute.before",
              {
                tool: MCP_RESOURCE_TOOLS.listTemplates,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                sessionMetadata: ctx.sessionMetadata,
              },
              { args },
            )
            const pluginResult = Tool.pluginResult(args)
            if (pluginResult) {
              yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.listTemplates}`, {
                kind: "plugin",
                intercepted: true,
                args: LogBody.clampBody(JSON.stringify(args)),
              })
              yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.listTemplates}`, {
                kind: "plugin",
                intercepted: true,
                output: pluginResult.output ? LogBody.clampBody(pluginResult.output) : "",
              })
              const output = withAttachments(ctx, pluginResult)
              yield* plugin.trigger(
                "tool.execute.after",
                {
                  tool: MCP_RESOURCE_TOOLS.listTemplates,
                  sessionID: ctx.sessionID,
                  callID: opts.toolCallId,
                  args,
                  sessionMetadata: ctx.sessionMetadata,
                },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }
            const parsed = parseListMcpResourcesArgs(args)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.listTemplates}`, {
              kind: "mcp.resource",
              args: LogBody.clampBody(JSON.stringify(args)),
            })
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const templates = Object.values(yield* mcp.resourceTemplates(parsed.server))
            const filtered = templates
              .filter((template) => !parsed.server || template.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uriTemplate).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uriTemplate,
                ),
              )
            const content = JSON.stringify({ resourceTemplates: filtered.map(formatMcpResourceTemplate) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.listTemplates}`, {
              kind: "mcp.resource",
              output: LogBody.clampBody(truncated.content),
            })
            const output = {
              title: parsed.server ? `MCP resource templates: ${parsed.server}` : "MCP resource templates",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: MCP_RESOURCE_TOOLS.listTemplates,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                args,
                sessionMetadata: ctx.sessionMetadata,
              },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }).pipe(logToolFailure(MCP_RESOURCE_TOOLS.listTemplates, "mcp.resource", args)),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.read] = tool({
      description: zh
        ? "使用服务器名称和资源 URI 读取 MCP 服务器上的特定资源。URI 是 MCP 标识符，不必是文件 URL。"
        : "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: zh
                ? "MCP 服务器名称，必须与 list_mcp_resources 返回的完全一致。"
                : "MCP server name exactly as returned by list_mcp_resources.",
            },
            uri: {
              type: "string",
              description: zh
                ? "要读取的资源 URI。使用 list_mcp_resources 返回的原始 URI 字符串。"
                : "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
            },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(toRecord(args), opts)
            yield* plugin.trigger(
              "tool.execute.before",
              {
                tool: MCP_RESOURCE_TOOLS.read,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                sessionMetadata: ctx.sessionMetadata,
              },
              { args },
            )
            const pluginResult = Tool.pluginResult(args)
            if (pluginResult) {
              yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.read}`, {
                kind: "plugin",
                intercepted: true,
                args: LogBody.clampBody(JSON.stringify(args)),
              })
              yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.read}`, {
                kind: "plugin",
                intercepted: true,
                output: pluginResult.output ? LogBody.clampBody(pluginResult.output) : "",
              })
              const output = withAttachments(ctx, pluginResult)
              yield* plugin.trigger(
                "tool.execute.after",
                {
                  tool: MCP_RESOURCE_TOOLS.read,
                  sessionID: ctx.sessionID,
                  callID: opts.toolCallId,
                  args,
                  sessionMetadata: ctx.sessionMetadata,
                },
                output,
              )
              if (opts.abortSignal?.aborted) {
                yield* input.processor.completeToolCall(opts.toolCallId, output)
              }
              return output
            }
            const parsed = parseReadMcpResourceArgs(args)
            const clients = yield* mcp.clients()
            const client = clients[parsed.server]
            if (!client) {
              throw new Error(`MCP server "${parsed.server}" is not connected`)
            }
            if (!client.getServerCapabilities()?.resources) {
              throw new Error(`MCP server "${parsed.server}" does not support resources`)
            }
            yield* Effect.logInfo(`[→ tool] ${MCP_RESOURCE_TOOLS.read}`, {
              kind: "mcp.resource",
              args: LogBody.clampBody(JSON.stringify(args)),
            })
            yield* ctx.ask({
              permission: "read",
              metadata: { server: parsed.server, uri: parsed.uri },
              patterns: [`mcp:${parsed.server}:${parsed.uri}`],
              always: [`mcp:${parsed.server}:*`],
            })

            const content = yield* mcp.readResource(parsed.server, parsed.uri)
            if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)

            const formatted = formatMcpResourceContent(parsed.server, parsed.uri, content)
            const truncated = yield* truncate.output(formatted.text, {}, input.agent)
            yield* Effect.logInfo(`[← tool] ${MCP_RESOURCE_TOOLS.read}`, {
              kind: "mcp.resource",
              output: LogBody.clampBody(truncated.content),
            })
            const output = {
              title: `MCP resource: ${parsed.uri}`,
              metadata: {
                server: parsed.server,
                uri: parsed.uri,
                contents: formatted.contents,
                attachments: formatted.attachments.length,
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
              attachments: formatted.attachments.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: MCP_RESOURCE_TOOLS.read,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                args,
                sessionMetadata: ctx.sessionMetadata,
              },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }).pipe(logToolFailure(MCP_RESOURCE_TOOLS.read, "mcp.resource", args)),
        )
      },
    })
  }

  for (const [key, item] of Object.entries(yield* mcp.tools())) {
    const execute = item.execute
    if (!execute) continue

    const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
    const transformed = ProviderTransform.schema(input.model, { ...schema, properties: schema.properties ?? {} })
    item.inputSchema = jsonSchema(transformed)
    item.execute = (args, opts) =>
      run.promise(
        Effect.gen(function* () {
          const ctx = context(args, opts)
          yield* plugin.trigger(
            "tool.execute.before",
            {
              tool: key,
              sessionID: ctx.sessionID,
              callID: opts.toolCallId,
              sessionMetadata: ctx.sessionMetadata,
            },
            { args },
          )
          const pluginResult = Tool.pluginResult(args)
          if (pluginResult) {
            yield* Effect.logInfo(`[→ tool] ${key}`, {
              kind: "plugin",
              intercepted: true,
              args: LogBody.clampBody(JSON.stringify(args)),
            })
            yield* Effect.logInfo(`[← tool] ${key}`, {
              kind: "plugin",
              intercepted: true,
              output: pluginResult.output ? LogBody.clampBody(pluginResult.output) : "",
            })
            const output = withAttachments(ctx, pluginResult)
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: key,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                args,
                sessionMetadata: ctx.sessionMetadata,
              },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }
          yield* Effect.logInfo(`[→ tool] ${key}`, {
            kind: "mcp",
            args: LogBody.clampBody(JSON.stringify(args)),
          })
          const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
            yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
            return yield* Effect.promise(() => execute(args, opts))
          }).pipe(
            Effect.withSpan("Tool.execute", {
              attributes: {
                "tool.name": key,
                "tool.call_id": opts.toolCallId,
                "session.id": ctx.sessionID,
                "message.id": input.processor.message.id,
              },
            }),
          )
          yield* plugin.trigger(
            "tool.execute.after",
            {
              tool: key,
              sessionID: ctx.sessionID,
              callID: opts.toolCallId,
              args,
              sessionMetadata: ctx.sessionMetadata,
            },
            result,
          )

          const textParts: string[] = []
          const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []
          for (const contentItem of result.content) {
            if (contentItem.type === "text") textParts.push(contentItem.text)
            else if (contentItem.type === "image") {
              attachments.push({
                type: "file",
                mime: contentItem.mimeType,
                url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
              })
            } else if (contentItem.type === "resource") {
              const { resource } = contentItem
              if (resource.text) textParts.push(resource.text)
              if (resource.blob) {
                const mime = resource.mimeType ?? "application/octet-stream"
                const size = base64Size(resource.blob)
                if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                  textParts.push(
                    `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
                  )
                  continue
                }
                if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                  textParts.push(
                    `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                  )
                  continue
                }
                attachments.push({
                  type: "file",
                  mime,
                  url: `data:${mime};base64,${resource.blob}`,
                  filename: resource.uri,
                })
              }
            }
          }

          const truncated = yield* truncate.output(textParts.join("\n\n"), {}, input.agent)
          yield* Effect.logInfo(`[← tool] ${key}`, {
            kind: "mcp",
            output: LogBody.clampBody(truncated.content),
          })
          const metadata = {
            ...result.metadata,
            truncated: truncated.truncated,
            ...(truncated.truncated && { outputPath: truncated.outputPath }),
          }

          const output = {
            title: "",
            metadata,
            output: truncated.content,
            attachments: attachments.map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
            content: result.content,
          }
          if (opts.abortSignal?.aborted) {
            yield* input.processor.completeToolCall(opts.toolCallId, output)
          }
          return output
        }).pipe(logToolFailure(key, "mcp", args)),
      )
    tools[key] = item
  }

  return tools
})

function logToolFailure(id: string, kind: string, args: unknown) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void
        const error = Cause.squash(exit.cause)
        const data = errorData(error)
        const fields = isRecord(data) ? data : {}
        const intercepted = Tool.pluginResult(args) !== undefined
        return Effect.logError(`[← tool] ${id}`, {
          kind: intercepted ? "plugin" : kind,
          intercepted,
          status: "error",
          args: LogBody.clampBody(JSON.stringify(args) ?? ""),
          error: typeof fields.message === "string" ? fields.message : errorMessage(error),
          errorType: typeof fields.type === "string" ? fields.type : undefined,
          stack: typeof fields.stack === "string" ? fields.stack : undefined,
          cause: typeof fields.cause === "string" ? fields.cause : undefined,
          formatted: typeof fields.formatted === "string" ? fields.formatted : undefined,
          causeTree: Cause.pretty(exit.cause),
        })
      }),
    )
}

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return {}
}

function parseListMcpResourcesArgs(value: unknown) {
  const args = toRecord(value)
  return { server: optionalString(args, "server") }
}

function parseReadMcpResourceArgs(value: unknown) {
  const args = toRecord(value)
  return { server: requiredString(args, "server"), uri: requiredString(args, "uri") }
}

function optionalString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string) {
  const value = optionalString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function formatMcpResource(resource: MCP.Resource) {
  const result = Object.fromEntries(Object.entries(resource).filter((entry) => entry[0] !== "client"))
  return { ...result, server: resource.client }
}

function formatMcpResourceTemplate(template: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(template).filter((entry) => entry[0] !== "client"))
  return { ...result, server: template.client }
}

function formatMcpResourceContent(server: string, uri: string, content: { contents: unknown }) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(isRecord)
  const text: string[] = []
  const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []

  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      const size = base64Size(item.blob)
      if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attachments.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${item.blob}`,
        filename: itemUri,
      })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }

  return {
    contents: items.length,
    attachments,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
}

function base64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

export * as SessionTools from "./tools"
