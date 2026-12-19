import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { GlobalBus } from "@/bus/global"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { InstanceRef } from "@/effect/instance-ref"
import { disposeInstance as runDisposers } from "@/effect/instance-registry"
import { clearDisposeSignal, signalDisposing } from "@/effect/instance-dispose-signal"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Context, Deferred, Duration, Effect, Exit, Layer, Option, Scope } from "effect"
import { type InstanceContext } from "./instance-context"
import { InstanceBootstrap } from "./bootstrap-service"
import { InstanceBootstrap as InstanceBootstrapGraph } from "./bootstrap"
import * as Project from "./project"
import { Warmup } from "./warmup"

export interface LoadInput {
  directory: string
  worktree?: string
  project?: Project.Info
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly reload: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly dispose: (ctx: InstanceContext) => Effect.Effect<void>
  readonly disposeDirectory: (directory: string) => Effect.Effect<void>
  readonly disposeAll: () => Effect.Effect<void>
  readonly provide: <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceStore") {}

export const use = serviceUse(Service)

interface Entry {
  readonly key: string
  readonly tenant?: PgTenant.Tenant
  readonly deferred: Deferred.Deferred<InstanceContext>
}

const cacheKeyOf = (directory: string, tenant: PgTenant.Tenant | undefined) =>
  tenant ? `${directory}\u0000${PgTenant.tenantKey(tenant)}` : directory

const currentTenant = Effect.serviceOption(PgTenant.TenantContext).pipe(
  Effect.map((tenant) => (tenant._tag === "Some" ? tenant.value : undefined)),
)

export const layer: Layer.Layer<Service, never, Project.Service | InstanceBootstrap.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const project = yield* Project.Service
    const bootstrap = yield* InstanceBootstrap.Service
    const scope = yield* Scope.Scope
    const cache = new Map<string, Entry>()

    const boot = (input: LoadInput & { directory: string }) =>
      Effect.gen(function* () {
        const ctx: InstanceContext =
          input.project && input.worktree
            ? {
                directory: input.directory,
                worktree: input.worktree,
                project: input.project,
              }
            : yield* project.fromDirectory(input.directory).pipe(
                Effect.map((result) => ({
                  directory: input.directory,
                  worktree: result.sandbox,
                  project: result.project,
                })),
              )
        yield* bootstrap.run.pipe(Effect.provideService(InstanceRef, ctx))
        return ctx
      }).pipe(Effect.withSpan("InstanceStore.boot"))

    const removeEntry = (key: string, entry: Entry) =>
      Effect.sync(() => {
        if (cache.get(key) !== entry) return false
        cache.delete(key)
        return true
      })

    const completeLoad = (directory: string, input: LoadInput, entry: Entry) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(boot({ ...input, directory }))
        if (Exit.isFailure(exit)) yield* removeEntry(entry.key, entry)
        yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
      })

    const emitDisposed = (input: { directory: string; project?: string; tenant?: PgTenant.Tenant }) =>
      Effect.sync(() => {
        GlobalBus.emit("event", {
          ...(input.tenant ? { tenant: input.tenant } : {}),
          directory: input.directory,
          project: input.project,
          workspace: WorkspaceContext.workspaceID,
          payload: {
            type: "server.instance.disposed",
            properties: {
              directory: input.directory,
            },
          },
        })
      })

    const disposeContext = Effect.fn("InstanceStore.disposeContext")(function* (
      ctx: InstanceContext,
      tenant?: PgTenant.Tenant,
    ) {
      yield* Effect.logInfo("disposing instance", { directory: ctx.directory })
      // 1. Signal in-flight HTTP handlers (e.g. blocking POST /message) that
      //    this instance is shutting down so they can return a 503 response
      //    before services are torn down.
      signalDisposing(ctx.directory, tenant)
      // 2. Brief grace period: handlers racing awaitDisposing() unblock
      //    immediately, but they still need a tick to produce their response.
      yield* Effect.sleep(Duration.millis(300))
      // 3. Tear down all instance services and resources.
      yield* Effect.promise(() => runDisposers(ctx.directory, tenant))
      clearDisposeSignal(ctx.directory, tenant)
      // 4. Notify SSE clients that this instance is gone.
      yield* emitDisposed({ directory: ctx.directory, project: ctx.project.id, ...(tenant ? { tenant } : {}) })
    })

    const disposeEntry = Effect.fnUntraced(function* (key: string, entry: Entry, ctx: InstanceContext) {
      if (cache.get(key) !== entry) return false
      yield* disposeContext(ctx, entry.tenant)
      if (cache.get(key) !== entry) return false
      cache.delete(key)
      return true
    })

    const load = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const started = Date.now()
          const tenant = yield* currentTenant
          const key = cacheKeyOf(directory, tenant)
          const existing = cache.get(key)
          if (existing) {
            // Only a request that actually waited for another request's bootstrap is
            // worth a line; an already-loaded instance resolves at once and would
            // otherwise log "joined duration=0" on every request.
            const pending = !Deferred.isDoneUnsafe(existing.deferred)
            const ctx = yield* restore(Deferred.await(existing.deferred))
            if (pending) yield* Effect.logInfo("[instance] joined", { directory, duration: Date.now() - started })
            return ctx
          }

          const entry: Entry = { key, tenant, deferred: Deferred.makeUnsafe<InstanceContext>() }
          cache.set(key, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("creating instance", { directory: directory })
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          const ctx = yield* restore(Deferred.await(entry.deferred))
          yield* Effect.logInfo("[instance] loaded", { directory, duration: Date.now() - started })
          return ctx
        }),
      ).pipe(Effect.withSpan("InstanceStore.load"))
    }

    const reload = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const tenant = yield* currentTenant
          const key = cacheKeyOf(directory, tenant)
          const previous = cache.get(key)
          const entry: Entry = { key, tenant, deferred: Deferred.makeUnsafe<InstanceContext>() }
          cache.set(key, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("reloading instance", { directory: directory })
            if (previous) {
              yield* Deferred.await(previous.deferred).pipe(Effect.ignore)
              yield* Effect.promise(() => runDisposers(directory, tenant))
              yield* emitDisposed({ directory, project: input.project?.id, ...(tenant ? { tenant } : {}) })
            }
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return yield* restore(Deferred.await(entry.deferred))
        }),
      ).pipe(Effect.withSpan("InstanceStore.reload"))
    }

    const directoryEntries = (directory: string, tenant?: PgTenant.Tenant) =>
      [...cache.entries()].filter(
        ([, entry]) =>
          entry.key === cacheKeyOf(directory, tenant) &&
          (tenant === undefined ? entry.tenant === undefined : PgTenant.sameTenant(entry.tenant, tenant)),
      )

    const dispose = Effect.fn("InstanceStore.dispose")(function* (ctx: InstanceContext) {
      const tenant = yield* currentTenant
      Warmup.clear(tenant)
      const entries = directoryEntries(FSUtil.resolve(ctx.directory), tenant)
      if (entries.length === 0) return yield* disposeContext(ctx, tenant)

      yield* Effect.forEach(
        entries,
        ([key, entry]) =>
          Effect.gen(function* () {
            const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) return yield* removeEntry(key, entry).pipe(Effect.asVoid)
            yield* disposeEntry(key, entry, exit.value).pipe(Effect.asVoid)
          }),
        { discard: true },
      )
    })

    const disposeDirectory = Effect.fn("InstanceStore.disposeDirectory")(function* (input: string) {
      const tenant = yield* currentTenant
      Warmup.clear(tenant)
      const directory = FSUtil.resolve(input)
      const entries = directoryEntries(directory, tenant)
      if (entries.length === 0) return
      yield* Effect.forEach(
        entries,
        ([key, entry]) =>
          Effect.gen(function* () {
            const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) return yield* removeEntry(key, entry).pipe(Effect.asVoid)
            yield* disposeEntry(key, entry, exit.value).pipe(Effect.asVoid)
          }),
        { discard: true },
      )
    })

    const disposeAllOnce = Effect.fnUntraced(function* () {
      Warmup.clear()
      yield* Effect.logInfo("disposing all instances")
      yield* Effect.forEach(
        [...cache.entries()],
        (item) =>
          Effect.gen(function* () {
            const exit = yield* Deferred.await(item[1].deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logWarning("instance dispose failed", { key: item[0], cause: exit.cause })
              yield* removeEntry(item[0], item[1])
              return
            }
            yield* disposeEntry(item[0], item[1], exit.value)
          }),
        { discard: true },
      )
    })

    const cachedDisposeAll = yield* Effect.cachedWithTTL(disposeAllOnce(), Duration.zero)
    const disposeAll = Effect.fn("InstanceStore.disposeAll")(function* () {
      return yield* cachedDisposeAll
    })

    const provide = <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      load(input).pipe(Effect.flatMap((ctx) => effect.pipe(Effect.provideService(InstanceRef, ctx))))

    yield* Effect.addFinalizer(() => disposeAll().pipe(Effect.ignore))

    return Service.of({
      load,
      reload,
      dispose,
      disposeDirectory,
      disposeAll,
      provide,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Project.defaultLayer))

export const node = LayerNode.make(layer, [Project.node, InstanceBootstrapGraph.node])

export * as InstanceStore from "./instance-store"
