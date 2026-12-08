import { describe, expect, test } from "bun:test"
import { ToolJsonSchema } from "../../src/tool/json-schema"
import type * as Tool from "../../src/tool/tool"

import { Parameters as Edit } from "../../src/tool/edit"
import { Parameters as Glob } from "../../src/tool/glob"
import { Parameters as Grep } from "../../src/tool/grep"
import { Parameters as Read } from "../../src/tool/read"
import { Parameters as Shell } from "../../src/tool/shell"
import { Parameters as Write } from "../../src/tool/write"

// The registry hands `fromTool` the real Def; these stand-ins carry only the
// fields the schema path reads, so the test does not have to run tool init.
const def = (id: string, parameters: Tool.Def["parameters"], slim?: Tool.Slim) =>
  ({ id, description: id, parameters, slim, execute: () => undefined }) as unknown as Tool.Def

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
