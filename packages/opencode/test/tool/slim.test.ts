import { describe, expect, test } from "bun:test"
import { ToolJsonSchema } from "../../src/tool/json-schema"
import type * as Tool from "../../src/tool/tool"

import { Parameters as Edit } from "../../src/tool/edit"
import { Parameters as Glob } from "../../src/tool/glob"
import { Parameters as Grep } from "../../src/tool/grep"
import { Parameters as Read } from "../../src/tool/read"
import { Parameters as Shell } from "../../src/tool/shell"
import { Parameters as Write } from "../../src/tool/write"
import { ShellPrompt } from "../../src/tool/shell/prompt"

// The registry hands `fromTool` the real Def; these stand-ins carry only the
// fields the schema path reads, so the test does not have to run tool init.
const def = (id: string, parameters: Tool.Def["parameters"], slim?: Tool.Slim, cn?: Tool.Slim) =>
  ({ id, description: id, parameters, slim, cn, execute: () => undefined }) as unknown as Tool.Def

const properties = (schema: unknown) => Object.keys((schema as { properties?: object }).properties ?? {})
const required = (schema: unknown) => [...((schema as { required?: string[] }).required ?? [])].sort()

describe("tool slim profile", () => {
  test("slim and full advertise the same parameter names and required list", () => {
    for (const [id, parameters] of [
      ["bash", Shell],
      ["edit", Edit],
      ["glob", Glob],
      ["grep", Grep],
      ["read", Read],
      ["write", Write],
    ] as const) {
      const item = def(id, parameters, { description: "slim", parameters: { nope: "ignored" } })
      const full = ToolJsonSchema.fromTool(item)
      const slim = ToolJsonSchema.fromTool(item, "slim")
      expect(properties(slim)).toEqual(properties(full))
      expect(required(slim)).toEqual(required(full))
    }
  })

  test("slim drops the $schema declaration and keeps full untouched", () => {
    const item = def("read", Read, { description: "slim" })
    expect(ToolJsonSchema.fromTool(item)).toHaveProperty("$schema")
    expect(ToolJsonSchema.fromTool(item, "slim")).not.toHaveProperty("$schema")
  })

  test("slim drops safe-integer bounds that full still carries", () => {
    const item = def("read", Read, { description: "slim" })
    const full = ToolJsonSchema.fromTool(item) as any
    const slim = ToolJsonSchema.fromTool(item, "slim") as any
    expect(full.properties.offset.maximum).toBe(Number.MAX_SAFE_INTEGER)
    expect(slim.properties.offset.maximum).toBeUndefined()
    expect(slim.properties.offset.type).toBe(full.properties.offset.type)
    // A real bound stays: offset is 1-indexed, so the floor is meaningful.
    expect(slim.properties.offset.minimum).toBe(full.properties.offset.minimum)
  })

  test("slim rewrites and clears parameter descriptions", () => {
    const item = def("grep", Grep, {
      description: "slim",
      parameters: { pattern: "", include: "One glob filter." },
    })
    const slim = ToolJsonSchema.fromTool(item, "slim") as any
    expect(slim.properties.pattern.description).toBeUndefined()
    expect(slim.properties.include.description).toBe("One glob filter.")
    expect((ToolJsonSchema.fromTool(item) as any).properties.pattern.description).toBeTruthy()
  })

  test("slim-cn applies Chinese parameter descriptions over the slim shape", () => {
    const item = def(
      "read",
      Read,
      { description: "slim" },
      {
        description: "中文",
        parameters: { filePath: "要读取的路径", offset: "起始行", limit: "行数上限" },
      },
    )
    const cn = ToolJsonSchema.fromTool(item, "slim-cn") as any
    const slim = ToolJsonSchema.fromTool(item, "slim") as any
    expect(cn.properties.filePath.description).toBe("要读取的路径")
    expect(cn.properties.offset.description).toBe("起始行")
    // slim-cn keeps the slim shape: machine noise is still stripped.
    expect(cn).not.toHaveProperty("$schema")
    expect(cn.properties.offset.maximum).toBeUndefined()
    // The English slim profile is untouched.
    expect(slim.properties.filePath.description).not.toBe("要读取的路径")
  })

  test("slim-cn falls back to the slim schema when a tool has no Chinese prose", () => {
    const item = def("read", Read, { description: "slim" })
    const cn = ToolJsonSchema.fromTool(item, "slim-cn") as any
    expect(cn).not.toHaveProperty("$schema")
    expect(cn.properties.offset.description).toBeTruthy()
  })

  test("slim-cn renders the bash description and parameters in Chinese", () => {
    const rendered = ShellPrompt.render("bash", "linux", { maxLines: 2000, maxBytes: 50000 }, 120000)
    expect(rendered.cn.description).toContain("执行 bash 命令")
    expect(rendered.cn.description).not.toContain("Execute a bash command")
    expect(rendered.cn.parameters).toEqual({
      command: "要执行的命令",
      timeout: "可选的超时时间，单位毫秒",
      workdir: "运行命令的工作目录，默认为当前目录。用它代替 'cd' 命令。",
    })
  })

  test("slim reaches descriptions nested under array items", () => {
    const schema = ToolJsonSchema.slim(
      {
        type: "object",
        properties: {
          questions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                options: {
                  type: "array",
                  items: { type: "object", properties: { label: { type: "string", description: "keep" } } },
                },
              },
            },
          },
        },
      },
      { description: "slim", parameters: { "questions.options.label": "rewritten" } },
    ) as any
    expect(schema.properties.questions.items.properties.options.items.properties.label.description).toBe("rewritten")
  })
})
