export * as EventV2 from "./event"

import { Cause, Context, Effect, Layer, Option, PubSub, Queue, Schema, Stream } from "effect"
import { Event } from "@opencode-ai/schema/event"
import type { Data, Definition, Payload as SchemaPayload } from "@opencode-ai/schema/event"
import { and, asc, eq, gt } from "drizzle-orm"
import { Database } from "./database/database"
import { PgEvent } from "./database/pg-event"
import { PgExecutionLease } from "./database/pg-execution-lease"
import { PgScope } from "./database/pg-scope"
import { PgTenant } from "./database/pg-tenant"
import { EventSequenceTable, EventTable } from "./event/sql"
import { Location } from "./location"
import { LayerNode } from "./effect/layer-node"
import { isDeepStrictEqual } from "node:util"
import { Durable } from "@opencode-ai/schema/durable-event-manifest"

export const ID = Event.ID
export type ID = import("@opencode-ai/schema/event").ID
export type { Data, Definition } from "@opencode-ai/schema/event"

export type Payload<D extends Definition = Definition> = SchemaPayload<D> & {
  readonly tenant?: PgTenant.Tenant
}

export type Subscriber<D extends Definition = Definition> = (event: Payload<D>) => Effect.Effect<void>
export type Unsubscribe = Effect.Effect<void>

export const latestSequence = Effect.fn("EventV2.latestSequence")(function* (
  database: Database.Interface | Database.Interface["db"],
  aggregateID: string,
) {
  if (isDatabase(database)) {
    if (database.storage === "postgres") return yield* PgEvent.latestSequence(database, aggregateID)
    database = database.db
  }
  const row = yield* database
    .select({ seq: EventSequenceTable.seq })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
    .get()
    .pipe(Effect.orDie)
  return row?.seq ?? -1
})

function isDatabase(value: unknown): value is Database.Interface {
  return typeof value === "object" && value !== null && "storage" in value
}

export type SerializedEvent = {
  readonly id: ID
  readonly type: string
  readonly seq: number
  readonly aggregateID: string
  readonly data: Record<string, unknown>
}

export class InvalidDurableEventError extends Schema.TaggedErrorClass<InvalidDurableEventError>()(
  "EventV2.InvalidDurableEvent",
  {
    type: Schema.String,
    message: Schema.String,
  },
) {}

export const define = Event.define
export const versionedType = Event.versionedType

export interface PublishOptions {
  readonly id?: ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
  /** Local operational projection committed atomically with a new durable event. Not replayed or serialized. */
  readonly commit?: (seq: number) => Effect.Effect<void>
}

export type BatchEntry<D extends Definition = Definition> = {
  readonly definition: D
  readonly data: Data<D>
  readonly options?: PublishOptions
}

export interface Interface {
  readonly publish: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options?: PublishOptions,
  ) => Effect.Effect<Payload<D>>
  /**
   * Publish several events at once. Durable entries sharing one aggregate are
   * committed in a single database transaction so they cost one fsync instead
   * of one per event. Events are notified in input order after the commit.
   */
  readonly publishBatch: (entries: ReadonlyArray<BatchEntry>) => Effect.Effect<ReadonlyArray<Payload>>
  readonly subscribe: <D extends Definition>(definition: D) => Stream.Stream<Payload<D>>
  readonly all: () => Stream.Stream<Payload>
  readonly durable: (input: { readonly aggregateID: string; readonly after?: number }) => Stream.Stream<Payload>
  /** @deprecated Use `all()` and consume the returned stream. */
  readonly listen: (listener: Subscriber) => Effect.Effect<Unsubscribe>
  readonly project: <D extends Definition>(definition: D, projector: Subscriber<D>) => Effect.Effect<void>
  readonly replay: (
    event: SerializedEvent,
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<void>
  readonly replayAll: (
    events: SerializedEvent[],
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<string | undefined>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Event") {}

export interface LayerOptions {
  readonly beforeAggregateRead?: (aggregateID: string) => Effect.Effect<void>
}

export const layerWith = (options?: LayerOptions) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const pubsub = {
        all: yield* PubSub.unbounded<Payload>(),
        durable: new Map<string, Set<PubSub.PubSub<void>>>(),
        typed: new Map<string, PubSub.PubSub<Payload>>(),
      }
      const projectors = new Map<string, Subscriber[]>()
      // TODO: Bind durable projectors to exact type+version before supporting incompatible historical payloads.
      const listeners = new Array<Subscriber>()
      const database = yield* Database.Service
      const db = database.db
      const isPg = database.storage === "postgres"

      const durableKey = (tenant: PgTenant.Tenant | undefined, aggregateID: string) =>
        tenant ? `${PgTenant.tenantKey(tenant)}\u0000${aggregateID}` : aggregateID

      const getOrCreate = (definition: Definition) =>
        Effect.gen(function* () {
          const existing = pubsub.typed.get(definition.type)
          if (existing) return existing
          const created = yield* PubSub.unbounded<Payload>()
          pubsub.typed.set(definition.type, created)
          return created
        })

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* PubSub.shutdown(pubsub.all)
          yield* Effect.forEach(
            pubsub.durable.values(),
            (pubsubs) => Effect.forEach(pubsubs, PubSub.shutdown, { discard: true }),
            { discard: true },
          )
          yield* Effect.forEach(pubsub.typed.values(), PubSub.shutdown, { discard: true })
        }),
      )

      function commitDurableEventPg(
        definition: Definition,
        event: Payload,
        input?: {
          readonly seq: number
          readonly aggregateID: string
          readonly ownerID?: string
          readonly strictOwner?: boolean
        },
        commit?: (seq: number) => Effect.Effect<void>,
      ) {
        return Effect.gen(function* () {
          const durable = definition?.durable
          if (!durable) return undefined
          const aggregateID = (event.data as Record<string, unknown>)[durable.aggregate]
          if (typeof aggregateID !== "string") {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: `Expected string aggregate field ${durable.aggregate}`,
              }),
            )
          }
          if (input && input.aggregateID !== aggregateID) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
              }),
            )
          }
          const list = projectors.get(event.type) ?? []
          const started = Date.now()
          const step = { read: 0, project: 0, sequence: 0, record: 0 }
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const committed = yield* PgScope.transaction(
                database,
                Effect.gen(function* () {
                  const scope = yield* PgScope.accessWith(database)
                  yield* PgExecutionLease.fence(scope, aggregateID)
                  yield* PgEvent.lockAggregate(scope, aggregateID)
                  const at = Date.now()
                  const row = yield* PgEvent.sequence(scope, aggregateID)
                  step.read = Date.now() - at
                  const latest = row?.seq ?? -1
                  const encoded = Schema.encodeUnknownSync(definition.data)(event.data) as Record<string, unknown>
                  if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
                    return yield* Effect.die(
                      new InvalidDurableEventError({
                        type: event.type,
                        message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
                      }),
                    )
                  }
                  if (input && input.seq <= latest) {
                    const stored = yield* PgEvent.findEventBySequence(scope, aggregateID, input.seq)
                    if (
                      stored?.id === event.id &&
                      stored.type === versionedType(definition.type, durable.version) &&
                      isDeepStrictEqual(stored.data, encoded)
                    ) {
                      if (input.ownerID && row?.ownerID == null) {
                        yield* PgEvent.setOwner(scope, aggregateID, input.ownerID)
                      }
                      return undefined
                    }
                    return yield* Effect.die(
                      new InvalidDurableEventError({
                        type: event.type,
                        message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
                      }),
                    )
                  }
                  if (input && row?.ownerID && row.ownerID !== input.ownerID) return undefined
                  const seq = input?.seq ?? latest + 1
                  if (input && seq !== latest + 1) {
                    return yield* Effect.die(
                      new InvalidDurableEventError({
                        type: event.type,
                        message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
                      }),
                    )
                  }
                  const stored = yield* PgEvent.findEventByID(scope, event.id)
                  if (stored)
                    return yield* Effect.die(
                      new InvalidDurableEventError({
                        type: event.type,
                        message: `Event ${event.id} already exists at aggregate ${stored.aggregate_id} sequence ${stored.seq}`,
                      }),
                    )
                  const committedEvent = {
                    ...event,
                    durable: { aggregateID, seq, version: durable.version },
                  } as Payload
                  const projectStarted = Date.now()
                  for (const projector of list) {
                    yield* projector(committedEvent)
                  }
                  step.project = Date.now() - projectStarted
                  if (commit) yield* commit(seq)
                  const sequenceStarted = Date.now()
                  yield* PgEvent.upsertSequence(scope, aggregateID, seq, row?.ownerID ?? input?.ownerID)
                  step.sequence = Date.now() - sequenceStarted
                  const recordStarted = Date.now()
                  yield* PgEvent.insertEvent(scope, {
                    id: event.id,
                    aggregateID,
                    seq,
                    type: versionedType(definition.type, durable.version),
                    data: encoded,
                    time: Date.now(),
                  })
                  step.record = Date.now() - recordStarted
                  return { aggregateID, seq }
                }),
              )
              if (committed) {
                yield* Effect.forEach(
                  pubsub.durable.get(durableKey(event.tenant, committed.aggregateID)) ?? [],
                  (wake) => PubSub.publish(wake, undefined),
                  { discard: true },
                )
              }
              yield* Effect.logInfo("[event] durable commit", {
                type: event.type,
                aggregateID,
                duration: Date.now() - started,
                read: step.read,
                project: step.project,
                sequence: step.sequence,
                record: step.record,
                wake: 0,
              })
              return committed
            }),
          )
        })
      }

      function commitDurableEvent(
        definition: Definition,
        event: Payload,
        input?: {
          readonly seq: number
          readonly aggregateID: string
          readonly ownerID?: string
          readonly strictOwner?: boolean
        },
        commit?: (seq: number) => Effect.Effect<void>,
      ) {
        return Effect.gen(function* () {
          if (isPg) return yield* commitDurableEventPg(definition, event, input, commit)
          const durable = definition?.durable
          if (durable) {
            const aggregateID = (event.data as Record<string, unknown>)[durable.aggregate]
            if (typeof aggregateID !== "string") {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Expected string aggregate field ${durable.aggregate}`,
                }),
              )
            } else {
              if (input && input.aggregateID !== aggregateID) {
                yield* Effect.die(
                  new InvalidDurableEventError({
                    type: event.type,
                    message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
                  }),
                )
              }
              const list = projectors.get(event.type) ?? []
              // Per-statement timings for one durable commit. A durable commit is one
              // transaction, so the gap between `duration` and the step sums is the
              // SQLite commit (fsync), which dominates on slow filesystems.
              const started = Date.now()
              const step = { read: 0, project: 0, sequence: 0, record: 0 }
              return yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const committed = yield* db
                    .transaction(
                      () =>
                        Effect.gen(function* () {
                          const at = Date.now()
                          const row = yield* db
                            .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
                            .from(EventSequenceTable)
                            .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                            .get()
                            .pipe(Effect.orDie)
                          step.read = Date.now() - at
                          const latest = row?.seq ?? -1
                          const encoded = Schema.encodeUnknownSync(definition.data)(event.data) as Record<
                            string,
                            unknown
                          >
                          if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
                              }),
                            )
                          }
                          if (input && input.seq <= latest) {
                            const stored = yield* db
                              .select()
                              .from(EventTable)
                              .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, input.seq)))
                              .get()
                              .pipe(Effect.orDie)
                            if (
                              stored?.id === event.id &&
                              stored.type === versionedType(definition.type, durable.version) &&
                              isDeepStrictEqual(stored.data, encoded)
                            ) {
                              if (input.ownerID && row?.ownerID == null) {
                                yield* db
                                  .update(EventSequenceTable)
                                  .set({ owner_id: input.ownerID })
                                  .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                                  .run()
                                  .pipe(Effect.orDie)
                              }
                              return
                            }
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
                              }),
                            )
                          }
                          if (input && row?.ownerID && row.ownerID !== input.ownerID) {
                            return
                          }
                          const seq = input?.seq ?? latest + 1
                          if (input && seq !== latest + 1) {
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
                              }),
                            )
                          }
                          const stored = yield* db
                            .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                            .from(EventTable)
                            .where(eq(EventTable.id, event.id))
                            .get()
                            .pipe(Effect.orDie)
                          if (stored)
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Event ${event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                              }),
                            )
                          const committed = {
                            ...event,
                            durable: { aggregateID, seq, version: durable.version },
                          } as Payload
                          const projectStarted = Date.now()
                          for (const projector of list) {
                            yield* projector(committed)
                          }
                          step.project = Date.now() - projectStarted
                          if (commit) yield* commit(seq)
                          const sequenceStarted = Date.now()
                          yield* db
                            .insert(EventSequenceTable)
                            .values([{ aggregate_id: aggregateID, seq, owner_id: input?.ownerID }])
                            .onConflictDoUpdate({
                              target: EventSequenceTable.aggregate_id,
                              set: {
                                seq,
                                ...(input?.ownerID && row?.ownerID == null ? { owner_id: input.ownerID } : {}),
                              },
                            })
                            .run()
                            .pipe(Effect.orDie)
                          step.sequence = Date.now() - sequenceStarted
                          const recordStarted = Date.now()
                          yield* db
                            .insert(EventTable)
                            .values([
                              {
                                id: event.id,
                                aggregate_id: aggregateID,
                                seq,
                                type: versionedType(definition.type, durable.version),
                                data: encoded,
                              },
                            ])
                            .run()
                            .pipe(Effect.orDie)
                          step.record = Date.now() - recordStarted
                          return { aggregateID, seq }
                        }),
                      { behavior: "immediate" },
                    )
                    .pipe(Effect.orDie)
                  const wakeStarted = Date.now()
                  if (committed) {
                    yield* Effect.forEach(
                      pubsub.durable.get(durableKey(event.tenant, committed.aggregateID)) ?? [],
                      (wake) => PubSub.publish(wake, undefined),
                      { discard: true },
                    )
                  }
                  yield* Effect.logInfo("[event] durable commit", {
                    type: event.type,
                    aggregateID,
                    duration: Date.now() - started,
                    read: step.read,
                    project: step.project,
                    sequence: step.sequence,
                    record: step.record,
                    wake: Date.now() - wakeStarted,
                  })
                  return committed
                }),
              )
            }
          }
        })
      }

      function publishEvent<D extends Definition>(definition: D, event: Payload<D>, commit?: PublishOptions["commit"]) {
        return Effect.gen(function* () {
          if (!definition?.durable && commit)
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: "Local commit hooks require a durable event",
              }),
            )
          if (definition?.durable) {
            const committed = yield* commitDurableEvent(definition, event as Payload, undefined, commit)
            if (committed) {
              event = {
                ...event,
                durable: {
                  aggregateID: committed.aggregateID,
                  seq: committed.seq,
                  version: definition.durable.version,
                },
              }
              yield* notify(event as Payload, true)
              return event
            }
          }
          yield* notify(event as Payload, false)
          return event
        })
      }

      const observe = (event: Payload, observer: (event: Payload) => Effect.Effect<void>) =>
        Effect.suspend(() => observer(event)).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("Event listener failed", { eventID: event.id, eventType: event.type, cause }),
          ),
        )

      function notify(event: Payload, isolateListeners: boolean) {
        return Effect.gen(function* () {
          yield* Effect.forEach(
            listeners,
            (listener) => (isolateListeners ? observe(event, listener) : listener(event)),
            { discard: true },
          )
          const typed = pubsub.typed.get(event.type)
          if (typed) yield* PubSub.publish(typed, event)
          yield* PubSub.publish(pubsub.all, event)
        })
      }

      function publish<D extends Definition>(definition: D, data: Data<D>, options?: PublishOptions) {
        return Effect.gen(function* () {
          const tenant = yield* captureTenant()
          const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
          const location =
            options?.location ??
            (serviceLocation
              ? { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
              : undefined)
          return yield* publishEvent(
            definition,
            {
              id: options?.id ?? ID.create(),
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(location ? { location } : {}),
              ...(tenant ? { tenant } : {}),
              data,
            } as Payload<D>,
            options?.commit,
          )
        })
      }

      const captureTenant = () =>
        Effect.gen(function* () {
          const option = yield* Effect.serviceOption(PgTenant.TenantContext)
          const tenant = Option.getOrUndefined(option)
          if (isPg && !tenant) {
            return yield* Effect.die(new PgTenant.TenantMissingError("tenant context is missing for event publication"))
          }
          return tenant
        })

      function publishBatch(entries: ReadonlyArray<BatchEntry>) {
        return Effect.gen(function* () {
          if (entries.length === 0) return []
          const tenant = yield* captureTenant()
          const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
          const payloads = entries.map((entry) => {
            const location =
              entry.options?.location ??
              (serviceLocation
                ? { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
                : undefined)
            return {
              definition: entry.definition,
              commit: entry.options?.commit,
              payload: {
                id: entry.options?.id ?? ID.create(),
                ...(entry.options?.metadata ? { metadata: entry.options.metadata } : {}),
                type: entry.definition.type,
                ...(location ? { location } : {}),
                ...(tenant ? { tenant } : {}),
                data: entry.data,
              } as Payload,
            }
          })
          const durable = payloads.flatMap((entry, index) =>
            entry.definition.durable ? [{ ...entry, index, durable: entry.definition.durable }] : [],
          )
          const results: Payload[] = payloads.map((entry) => entry.payload)
          if (durable.length > 0) {
            if (durable.some((entry) => entry.commit))
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: durable[0]!.definition.type,
                  message: "Batch commit hooks are not supported",
                }),
              )
            const aggregateID = aggregateOf(durable[0]!.definition, durable[0]!.payload)
            if (aggregateID === undefined)
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: durable[0]!.definition.type,
                  message: `Expected string aggregate field ${durable[0]!.durable.aggregate}`,
                }),
              )
            if (durable.some((entry) => aggregateOf(entry.definition, entry.payload) !== aggregateID))
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: durable[0]!.definition.type,
                  message: "Batch durable events must belong to the same aggregate",
                }),
              )
            if (isPg) {
              yield* Effect.uninterruptible(
                PgScope.transaction(
                  database,
                  Effect.gen(function* () {
                    const scope = yield* PgScope.accessWith(database)
                    yield* PgExecutionLease.fence(scope, aggregateID)
                    yield* PgEvent.lockAggregate(scope, aggregateID)
                    const row = yield* PgEvent.sequence(scope, aggregateID)
                    let latest = row?.seq ?? -1
                    yield* PgEvent.upsertSequence(scope, aggregateID, latest + durable.length, row?.ownerID)
                    for (const entry of durable) {
                      const encoded = Schema.encodeUnknownSync(entry.definition.data)(entry.payload.data) as Record<
                        string,
                        unknown
                      >
                      const stored = yield* PgEvent.findEventByID(scope, entry.payload.id)
                      if (stored)
                        yield* Effect.die(
                          new InvalidDurableEventError({
                            type: entry.definition.type,
                            message: `Event ${entry.payload.id} already exists at aggregate ${stored.aggregate_id} sequence ${stored.seq}`,
                          }),
                        )
                      const seq = latest + 1
                      latest = seq
                      const committed = {
                        ...entry.payload,
                        durable: { aggregateID, seq, version: entry.durable.version },
                      } as Payload
                      for (const projector of projectors.get(entry.definition.type) ?? []) {
                        yield* projector(committed)
                      }
                      yield* PgEvent.insertEvent(scope, {
                        id: entry.payload.id,
                        aggregateID,
                        seq,
                        type: versionedType(entry.definition.type, entry.durable.version),
                        data: encoded,
                        time: Date.now(),
                      })
                      results[entry.index] = committed
                    }
                  }),
                ),
              )
            } else {
            yield* Effect.uninterruptible(
              db
                .transaction(
                  () =>
                    Effect.gen(function* () {
                      const row = yield* db
                        .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
                        .from(EventSequenceTable)
                        .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                        .get()
                        .pipe(Effect.orDie)
                      let latest = row?.seq ?? -1
                      // The event table references the sequence aggregate, so the
                      // sequence row must exist before any event row is inserted.
                      yield* db
                        .insert(EventSequenceTable)
                        .values([{ aggregate_id: aggregateID, seq: latest + durable.length, owner_id: row?.ownerID }])
                        .onConflictDoUpdate({
                          target: EventSequenceTable.aggregate_id,
                          set: { seq: latest + durable.length },
                        })
                        .run()
                        .pipe(Effect.orDie)
                      for (const entry of durable) {
                        const encoded = Schema.encodeUnknownSync(entry.definition.data)(entry.payload.data) as Record<
                          string,
                          unknown
                        >
                        const stored = yield* db
                          .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                          .from(EventTable)
                          .where(eq(EventTable.id, entry.payload.id))
                          .get()
                          .pipe(Effect.orDie)
                        if (stored)
                          yield* Effect.die(
                            new InvalidDurableEventError({
                              type: entry.definition.type,
                              message: `Event ${entry.payload.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                            }),
                          )
                        const seq = latest + 1
                        latest = seq
                        const committed = {
                          ...entry.payload,
                          durable: { aggregateID, seq, version: entry.durable.version },
                        } as Payload
                        for (const projector of projectors.get(entry.definition.type) ?? []) {
                          yield* projector(committed)
                        }
                        yield* db
                          .insert(EventTable)
                          .values([
                            {
                              id: entry.payload.id,
                              aggregate_id: aggregateID,
                              seq,
                              type: versionedType(entry.definition.type, entry.durable.version),
                              data: encoded,
                            },
                          ])
                          .run()
                          .pipe(Effect.orDie)
                        results[entry.index] = committed
                      }
                    }),
                  { behavior: "immediate" },
                )
                .pipe(Effect.orDie),
            )
            }
            yield* Effect.uninterruptible(
              Effect.forEach(pubsub.durable.get(durableKey(tenant, aggregateID)) ?? [], (wake) => PubSub.publish(wake, undefined), {
                discard: true,
              }),
            )
          }
          for (const [index, entry] of payloads.entries()) {
            yield* notify(results[index]!, entry.definition.durable !== undefined)
          }
          return results
        })
      }

      function aggregateOf(definition: Definition, event: Payload): string | undefined {
        const durable = definition.durable
        if (!durable) return undefined
        const aggregateID = (event.data as Record<string, unknown>)[durable.aggregate]
        return typeof aggregateID === "string" ? aggregateID : undefined
      }

      function replay(
        event: SerializedEvent,
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const definition = Durable.get(event.type)
          if (!definition?.durable) {
            yield* Effect.die(
              new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` }),
            )
          } else {
            const tenant = yield* captureTenant()
            const payload = {
              id: event.id,
              ...(tenant ? { tenant } : {}),
              type: definition.type,
              data: Schema.decodeUnknownSync(definition.data)(event.data),
            } as Payload
            const committed = yield* commitDurableEvent(definition, payload, {
              seq: event.seq,
              aggregateID: event.aggregateID,
              ownerID: options?.ownerID,
              strictOwner: options?.strictOwner,
            })
            if (committed && options?.publish) {
              yield* notify(
                {
                  ...payload,
                  durable: {
                    aggregateID: committed.aggregateID,
                    seq: committed.seq,
                    version: definition.durable.version,
                  },
                },
                true,
              )
            }
          }
        })
      }

      function replayAll(
        events: SerializedEvent[],
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const source = events[0]?.aggregateID
          if (!source) return undefined
          if (events.some((event) => event.aggregateID !== source)) {
            yield* Effect.die(
              new InvalidDurableEventError({
                type: events[0]?.type ?? "unknown",
                message: "Replay events must belong to the same aggregate",
              }),
            )
          }
          const start = events[0]?.seq ?? 0
          for (const [index, event] of events.entries()) {
            const seq = start + index
            if (event.seq !== seq) {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Replay sequence mismatch at index ${index}: expected ${seq}, got ${event.seq}`,
                }),
              )
            }
          }
          for (const event of events) {
            yield* replay(event, options)
          }
          return source
        })
      }

      function remove(aggregateID: string) {
        if (isPg) {
          return PgScope.transaction(
            database,
            Effect.gen(function* () {
              const scope = yield* PgScope.accessWith(database)
              yield* PgEvent.deleteAggregate(scope, aggregateID)
            }),
          )
        }
        return db
          .transaction(() =>
            Effect.gen(function* () {
              yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
              yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
            }),
          )
          .pipe(Effect.orDie)
      }

      function claim(aggregateID: string, ownerID: string) {
        if (isPg) {
          return Effect.gen(function* () {
            const scope = yield* PgScope.accessWith(database)
            yield* PgEvent.setOwner(scope, aggregateID, ownerID)
          })
        }
        return db
          .update(EventSequenceTable)
          .set({ owner_id: ownerID })
          .where(eq(EventSequenceTable.aggregate_id, aggregateID))
          .run()
          .pipe(Effect.orDie)
      }

      const subscribe = <D extends Definition>(definition: D): Stream.Stream<Payload<D>> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const tenant = yield* captureTenant()
            const typed = yield* getOrCreate(definition)
            return Stream.fromPubSub(typed).pipe(
              Stream.filter((event) => PgTenant.matches(tenant, event.tenant)),
            )
          }),
        ).pipe(Stream.map((event) => event as Payload<D>))

      const streamAll = (): Stream.Stream<Payload> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const tenant = yield* captureTenant()
            if (!isPg) {
              return Stream.fromPubSub(pubsub.all).pipe(
                Stream.filter((event) => PgTenant.matches(tenant, event.tenant)),
              )
            }
            return Stream.callback<Payload>((queue) =>
              Effect.gen(function* () {
                const seen = new Map<string, number>()
                const offer = (event: Payload) => {
                  if (!PgTenant.matches(tenant, event.tenant)) return
                  if (seen.has(event.id)) return
                  const now = Date.now()
                  seen.set(event.id, now)
                  if (seen.size > 4096) {
                    for (const [id, at] of seen) {
                      if (now - at > 60_000) seen.delete(id)
                    }
                  }
                  Queue.offerUnsafe(queue, event)
                }
                const listener = (event: Payload) => Effect.sync(() => offer(event))
                yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    listeners.push(listener)
                    return () => {
                      const index = listeners.indexOf(listener)
                      if (index >= 0) listeners.splice(index, 1)
                    }
                  }),
                  (remove) => Effect.sync(remove),
                )
                yield* Effect.gen(function* () {
                  let cursor = { time: Date.now(), aggregateID: "", seq: -1 }
                  let idle = 0
                  while (true) {
                    yield* Effect.sleep(idle === 0 ? "250 millis" : "1000 millis")
                    let count = 0
                    while (true) {
                      const scope = yield* PgScope.accessWith(database)
                      const rows = yield* PgEvent.readAllAfter(scope, cursor, 500)
                      count = rows.length
                      if (rows.length === 0) break
                      for (const row of rows) {
                        const location = {
                          directory: row.directory,
                          ...(row.workspace_id ? { workspaceID: row.workspace_id } : {}),
                        } as unknown as Location.Ref
                        offer(mapStoredEvent(row, scope.tenant, location))
                        cursor = { time: row.time, aggregateID: row.aggregate_id, seq: row.seq }
                      }
                      if (rows.length < 500) break
                    }
                    idle = count === 0 ? Math.min(idle + 1, 4) : 0
                  }
                }).pipe(Effect.forkScoped)
              }),
            )
          }),
        )

      const decodeSerializedEvent = (event: SerializedEvent) => {
        const definition = Durable.get(event.type)
        if (!definition?.durable) {
          throw new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` })
        }
        return {
          id: event.id,
          type: definition.type,
          durable: { aggregateID: event.aggregateID, seq: event.seq, version: definition.durable.version },
          data: Schema.decodeUnknownSync(definition.data)(event.data),
        }
      }

      const mapStoredEvent = (
        event: {
          readonly id: string
          readonly aggregate_id: string
          readonly seq: number
          readonly type: string
          readonly data: unknown
        },
        tenant?: PgTenant.Tenant,
        location?: Location.Ref,
      ) =>
        ({
          ...decodeSerializedEvent({
            id: event.id as ID,
            aggregateID: event.aggregate_id,
            seq: event.seq,
            type: event.type,
            data: event.data as Record<string, unknown>,
          }),
          ...(tenant ? { tenant } : {}),
          ...(location ? { location } : {}),
        }) as Payload

      const readAfter = (aggregateID: string, after: number) => {
        const before = options?.beforeAggregateRead?.(aggregateID) ?? Effect.void
        if (isPg) {
          return before.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const scope = yield* PgScope.accessWith(database)
                const rows = yield* PgEvent.readAfter(scope, aggregateID, after)
                return rows.map((row) => mapStoredEvent(row, scope.tenant))
              }),
            ),
          )
        }
        return before.pipe(
          Effect.andThen(
            db
              .select()
              .from(EventTable)
              .where(and(eq(EventTable.aggregate_id, aggregateID), gt(EventTable.seq, after)))
              .orderBy(asc(EventTable.seq))
              .all()
              .pipe(Effect.orDie),
          ),
          Effect.map((rows) => rows.map((row) => mapStoredEvent(row))),
        )
      }

      const subscribeDurable = (aggregateID: string) =>
        Effect.gen(function* () {
          const tenant = yield* captureTenant()
          const key = durableKey(tenant, aggregateID)
          const wake = yield* PubSub.sliding<void>(1)
          const subscription = yield* PubSub.subscribe(wake)
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const wakes = pubsub.durable.get(key) ?? new Set()
              wakes.add(wake)
              pubsub.durable.set(key, wakes)
            }),
            () =>
              Effect.sync(() => {
                const wakes = pubsub.durable.get(key)
                wakes?.delete(wake)
                if (wakes?.size === 0) pubsub.durable.delete(key)
              }).pipe(Effect.andThen(PubSub.shutdown(wake))),
          )
          return subscription
        })

      const durable = (input: { readonly aggregateID: string; readonly after?: number }): Stream.Stream<Payload> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const tenant = yield* captureTenant()
            let sequence = input.after ?? -1
            const read = Effect.suspend(() => readAfter(input.aggregateID, sequence)).pipe(
              Effect.tap((events) =>
                Effect.sync(() => {
                  sequence = events.at(-1)?.durable?.seq ?? sequence
                }),
              ),
              Effect.map((events) => events.filter((event) => PgTenant.matches(tenant, event.tenant))),
            )
            if (isPg) {
              const historical = yield* read
              const live = Stream.tick("250 millis").pipe(
                Stream.mapEffect(() => read),
                Stream.flattenIterable,
              )
              return Stream.concat(Stream.fromIterable(historical), live)
            }
            const wakes = yield* subscribeDurable(input.aggregateID)
            const historical = yield* read
            const live = Stream.fromSubscription(wakes).pipe(
              Stream.mapEffect(() => read),
              Stream.flattenIterable,
            )
            return Stream.concat(Stream.fromIterable(historical), live)
          }),
        )

      const listen = (listener: Subscriber): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          listeners.push(listener)
          return Effect.sync(() => {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          })
        })

      const project = <D extends Definition>(definition: D, projector: Subscriber<D>): Effect.Effect<void> =>
        Effect.sync(() => {
          const list = projectors.get(definition.type) ?? []
          list.push((event) => projector(event as Payload<D>))
          projectors.set(definition.type, list)
        })

      return Service.of({
        publish,
        publishBatch,
        subscribe,
        all: streamAll,
        durable,
        listen,
        project,
        replay,
        replayAll,
        remove,
        claim,
      })
    }),
  )

export const layer = layerWith()
export const node = LayerNode.make(layer, [Database.node])

export const defaultLayer = layer.pipe(Layer.provide(Database.defaultLayer))
