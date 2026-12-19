import { Schema, SchemaGetter } from "effect"

export const QueryBoolean = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value) => (value ? "true" : "false")),
  }),
)

export const QueryBooleanOpenApi = {
  anyOf: [{ type: "boolean" }, { type: "string", enum: ["true", "false"] }],
}

// B2 postgres mode validates these with PgWindow.resolve; invalid values fail 400.
export const TimeRangeQueryFields = {
  time_from: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9]+$/))),
  time_to: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9]+$/))),
}
