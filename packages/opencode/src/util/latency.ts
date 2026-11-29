import { Effect, Exit } from "effect"

// TEMP diagnostics for the cold-start gap between an HTTP prompt request and
// the first model turn: log the wall-clock cost of each stage so the slow one
// is visible in the INFO log. Drop this module once the gap is localized.
export const stage = <A, E, R>(
  name: string,
  effect: Effect.Effect<A, E, R>,
  detail?: (value: A) => Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const started = Date.now()
    const exit = yield* effect.pipe(Effect.exit)
    yield* Effect.logInfo(`[latency] ${name}`, {
      ms: Date.now() - started,
      ok: Exit.isSuccess(exit),
      ...(Exit.isSuccess(exit) && detail ? detail(exit.value) : {}),
    })
    if (Exit.isSuccess(exit)) return exit.value
    return yield* Effect.failCause(exit.cause)
  })
