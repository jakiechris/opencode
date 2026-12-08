import { Npm } from "@opencode-ai/core/npm"
import { Effect, Layer } from "effect"

export const noop = Layer.mock(Npm.Service)({
  install: () => Effect.void,
})

// Records the directories Config asks to install into. A real Arborist reify of
// @opencode-ai/plugin takes ~90s and writes 271MB, so assert on the request instead
// of on a node_modules tree.
export const recording = () => {
  const calls: string[] = []
  return {
    calls,
    layer: Layer.mock(Npm.Service)({
      install: (dir: string) =>
        Effect.sync(() => {
          calls.push(dir)
        }),
    }),
  }
}

export * as NpmTest from "./npm"
