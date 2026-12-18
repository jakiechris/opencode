import path from "path"
import { Cause, Effect, Schema } from "effect"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Skill } from "../skill"
import * as Tool from "./tool"
import DESCRIPTION from "./skill.txt"
import DESCRIPTION_SLIM from "./skill-slim.txt"
import DESCRIPTION_CN from "./skill-cn.txt"

export const Parameters = Schema.Struct({
  name: Schema.String.annotate({ description: "The name of the skill from available_skills" }),
})

export const SkillTool = Tool.define(
  "skill",
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const ripgrep = yield* Ripgrep.Service

    return {
      description: DESCRIPTION,
      slim: { description: DESCRIPTION_SLIM, parameters: { name: "" } },
      cn: {
        description: DESCRIPTION_CN,
        parameters: { name: "要加载的技能名称，来自系统提示中的技能列表" },
      },
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const info = yield* skill
            .require(params.name)
            .pipe(
              Effect.tapError((error) =>
                Effect.logError("skill tool failed to load skill", { name: params.name, error: String(error) }),
              ),
              Effect.catchTag("Skill.NotFoundError", (error) => Effect.die(new Error(error.message))),
            )

          yield* ctx.ask({
            permission: "skill",
            patterns: [params.name],
            always: [params.name],
            metadata: {},
          })

          const dir = path.dirname(info.location)
          const base = dir
          const files = yield* ripgrep.find({
            cwd: dir,
            pattern: "!**/SKILL.md",
            hidden: true,
            follow: false,
            signal: ctx.abort,
            limit: 10,
          }).pipe(
            Effect.tapError((error) =>
              Effect.logError("skill tool failed to list files", { name: params.name, dir, error: String(error) }),
            ),
          )

          return {
            title: `Loaded skill: ${info.name}`,
            output: [
              `<skill_content name="${info.name}">`,
              `# Skill: ${info.name}`,
              "",
              info.content.trim(),
              "",
              `Base directory for this skill: ${base}`,
              "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
              "Note: file list is sampled.",
              "",
              "<skill_files>",
              files.map((file) => `<file>${path.resolve(dir, file.path)}</file>`).join("\n"),
              "</skill_files>",
              "</skill_content>",
            ].join("\n"),
            metadata: {
              name: info.name,
              dir,
            },
          }
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logError("skill tool failed", { name: params.name, cause: Cause.pretty(cause) }),
          ),
          Effect.orDie,
        ),
    }
  }),
)
