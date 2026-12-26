import { describe, expect, test } from "bun:test"
import { providerOptions } from "../../../../src/component/dialog-provider"

describe("providerOptions", () => {
  test("uses Providers as the provider category", () => {
    expect(providerOptions([{ id: "mistral", name: "Mistral" }])[0]?.category).toBe("Providers")
  })

  test("sorts providers alphabetically by name", () => {
    expect(
      providerOptions([
        { id: "custom-z", name: "Zebra Provider" },
        { id: "openai", name: "OpenAI" },
        { id: "anthropic", name: "Anthropic" },
      ]).map((option) => option.value),
    ).toEqual(["anthropic", "openai", "custom-z"])
  })
})
