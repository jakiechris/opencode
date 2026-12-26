import { describe, expect, test } from "bun:test"
import { NamedError } from "@opencode-ai/core/util/error"
import { MessageError } from "../../src/session/message-error"

describe("util.error", () => {
  test("named errors without fields serialize data", () => {
    expect(new MessageError.OutputLengthError({}).toObject()).toEqual({ name: "MessageOutputLengthError", data: {} })
  })
})
