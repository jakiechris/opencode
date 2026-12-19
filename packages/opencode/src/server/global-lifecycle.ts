import { GlobalBus } from "@/bus/global"
import { InstanceStore } from "@/project/instance-store"
import { Effect, Option } from "effect"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { Event } from "./event"

export const emitGlobalDisposed = Effect.gen(function* () {
  const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
  GlobalBus.emit("event", {
    ...(tenant ? { tenant } : {}),
    directory: "global",
    payload: {
      type: Event.Disposed.type,
      properties: {},
    },
  })
})

export const disposeAllInstancesAndEmitGlobalDisposed = Effect.fn("Server.disposeAllInstancesAndEmitGlobalDisposed")(
  function* (options?: { swallowErrors?: boolean }) {
    const store = yield* InstanceStore.Service
    yield* Effect.gen(function* () {
      yield* options?.swallowErrors
        ? store.disposeAll().pipe(Effect.catchCause((cause) => Effect.logWarning("global disposal failed", { cause })))
        : store.disposeAll()
      yield* emitGlobalDisposed
    }).pipe(Effect.uninterruptible)
  },
)

export * as GlobalLifecycle from "./global-lifecycle"
