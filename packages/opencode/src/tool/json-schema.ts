import type { JSONSchema7 } from "@ai-sdk/provider"
import { JsonSchema, Schema } from "effect"
import type * as Tool from "./tool"
import type { SessionV1 } from "@opencode-ai/core/v1/session"

type JsonObject = Record<string, unknown>
const cache = new WeakMap<Schema.Top, JSONSchema7>()

export function fromSchema(schema: Schema.Top): JSONSchema7 {
  const cached = cache.get(schema)
  if (cached) return cached

  const document = Schema.toJsonSchemaDocument(schema, { additionalProperties: true })
  const result = normalize({
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...document.schema,
    ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}),
  })
  const inlined = dropDefinitionsIfResolved(inlineLocalReferences(result))
  if (!isJsonSchema(inlined)) throw new Error("tool JSON Schema helper produced a non-schema value")
  cache.set(schema, inlined)
  return inlined
}

export function fromTool(tool: Tool.Def, profile?: SessionV1.PromptProfile): JSONSchema7 {
  const base = tool.jsonSchema ?? fromSchema(tool.parameters as Schema.Top)
  // `fromSchema` caches the expensive part; the slim pass is a walk over a
  // handful of small nodes, so it runs per turn rather than holding a second
  // cache that would have to be keyed by both schema and override set.
  if (profile === "slim") return slim(base, tool.slim)
  if (profile === "slim-cn") return slim(base, tool.cn)
  return base
}

/**
 * Strips the machine noise that no provider needs — the `$schema` declaration
 * and the safe-integer bounds Effect Schema adds to every unbounded integer —
 * then applies the tool's own slim prose overrides.
 */
export function slim(schema: JSONSchema7, overrides?: Tool.Slim): JSONSchema7 {
  const { $schema: _, ...rest } = schema
  const stripped = dropIntegerBounds(rest)
  if (!isJsonSchema(stripped)) throw new Error("tool JSON Schema helper produced a non-schema value")
  for (const [path, description] of Object.entries(overrides?.parameters ?? {})) {
    describeAt(stripped, path.split("."), description)
  }
  return stripped
}

function dropIntegerBounds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropIntegerBounds)
  if (!isRecord(value)) return value
  const entries = Object.entries(value).map(([key, item]) => [key, dropIntegerBounds(item)] as const)
  const result = Object.fromEntries(entries)
  if (result.type === "integer") {
    if (result.maximum === Number.MAX_SAFE_INTEGER) delete result.maximum
    if (result.minimum === Number.MIN_SAFE_INTEGER) delete result.minimum
  }
  return result
}

// Walks `properties` / array `items` so a path like `questions.options.preview`
// reaches a property nested inside two arrays of objects.
function resolveParent(schema: unknown, path: string[]): JsonObject | undefined {
  let node: unknown = schema
  for (const segment of path.slice(0, -1)) {
    while (isRecord(node) && node.properties === undefined && node.items !== undefined) node = node.items
    if (!isRecord(node) || !isRecord(node.properties)) return undefined
    node = node.properties[segment]
  }
  while (isRecord(node) && node.properties === undefined && node.items !== undefined) node = node.items
  if (!isRecord(node) || !isRecord(node.properties)) return undefined
  return node
}

function describeAt(schema: unknown, path: string[], description: string) {
  const parent = resolveParent(schema, path)
  if (!parent || !isRecord(parent.properties)) return
  const target = parent.properties[path[path.length - 1]]
  if (!isRecord(target)) return
  if (description === "") delete target.description
  else target.description = description
}

function normalize(value: unknown, options: { stripNull?: boolean } = {}): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item))
  if (!isRecord(value)) return value

  const required = Array.isArray(value.required)
    ? new Set(value.required.filter((item) => typeof item === "string"))
    : undefined
  const schema = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "properties" && isRecord(item)
        ? Object.fromEntries(
            Object.entries(item).map(([name, property]) => [
              name,
              normalize(property, { stripNull: !required?.has(name) }),
            ]),
          )
        : normalize(item),
    ]),
  )

  if (schema.additionalProperties === true) delete schema.additionalProperties

  if (options.stripNull && Array.isArray(schema.anyOf)) {
    const withoutNull = schema.anyOf.filter((item) => !isRecord(item) || item.type !== "null")
    if (withoutNull.length !== schema.anyOf.length) return normalize({ ...schema, anyOf: withoutNull })
  }

  if (Array.isArray(schema.anyOf)) {
    const withoutNull = schema.anyOf
    const number = withoutNull.find((item) => isRecord(item) && item.type === "number")
    const nonFinite = withoutNull.filter(
      (item) => isRecord(item) && Array.isArray(item.enum) && item.enum.every((entry) => isNonFiniteNumber(entry)),
    )
    if (number && nonFinite.length === withoutNull.length - 1) {
      const { anyOf: _, ...rest } = schema
      return normalize({ ...number, ...rest })
    }

    if (isEmptyStructUnion(withoutNull)) {
      const { anyOf: _, ...rest } = schema
      return normalize({ type: "object", properties: {}, ...rest })
    }

    if (withoutNull.length === 1 && isRecord(withoutNull[0])) {
      const { anyOf: _, ...rest } = schema
      return normalize({ ...withoutNull[0], ...rest })
    }
  }

  if (Array.isArray(schema.allOf) && schema.allOf.every(isRecord) && canFlattenAllOf(schema.allOf, schema)) {
    const { allOf, ...rest } = schema
    return normalize({ ...Object.assign({}, ...allOf), ...rest })
  }

  if (schema.type === "integer" && schema.maximum === undefined) {
    return { minimum: Number.MIN_SAFE_INTEGER, ...schema, maximum: Number.MAX_SAFE_INTEGER }
  }

  return schema
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isJsonSchema(value: unknown): value is JSONSchema7 {
  return typeof value === "boolean" || isRecord(value)
}

function isNonFiniteNumber(value: unknown) {
  return value === "NaN" || value === "Infinity" || value === "-Infinity"
}

function isEmptyStructUnion(items: unknown[]) {
  return (
    items.length === 2 &&
    items.some((item) => isRecord(item) && item.type === "object" && item.properties === undefined) &&
    items.some((item) => isRecord(item) && item.type === "array" && item.items === undefined)
  )
}

function canFlattenAllOf(allOf: JsonObject[], parent: JsonObject) {
  const keys = new Set(Object.keys(parent).filter((key) => key !== "allOf"))
  return allOf.every((item) =>
    Object.keys(item).every((key) => {
      if (keys.has(key)) return false
      keys.add(key)
      return true
    }),
  )
}

function inlineLocalReferences(value: unknown, definitions?: JsonObject, seen = new Set<string>()): unknown {
  if (Array.isArray(value)) return value.map((item) => inlineLocalReferences(item, definitions, seen))
  if (!isRecord(value)) return value

  const localDefinitions = definitions ?? (isRecord(value.$defs) ? value.$defs : undefined)
  if (typeof value.$ref === "string" && localDefinitions) {
    const name = value.$ref.match(/^#\/\$defs\/(.+)$/)?.[1] ?? value.$ref.match(/^#\/definitions\/(.+)$/)?.[1]
    if (name && !seen.has(name)) {
      const target = localDefinitions[name]
      if (target) {
        const { $ref: _, ...rest } = value
        return inlineLocalReferences(
          { ...(isRecord(target) ? target : {}), ...rest },
          localDefinitions,
          new Set(seen).add(name),
        )
      }
    }
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, inlineLocalReferences(item, localDefinitions, seen)]),
  )
}

function dropDefinitionsIfResolved(value: unknown): unknown {
  if (!isRecord(value) || hasLocalReference(value)) return value
  const { $defs: _, definitions: __, ...rest } = value
  return rest
}

function hasLocalReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasLocalReference)
  if (!isRecord(value)) return false
  if (
    typeof value.$ref === "string" &&
    (value.$ref.startsWith("#/$defs/") || value.$ref.startsWith("#/definitions/"))
  ) {
    return true
  }
  return Object.values(value).some(hasLocalReference)
}

export * as ToolJsonSchema from "./json-schema"
