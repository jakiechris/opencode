export * as SessionInput from "./input"

import { and, asc, eq, isNull, lte } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Admitted, Delivery } from "@opencode-ai/schema/session-input"
import type { Database } from "../database/database"
import { PgScope } from "../database/pg-scope"
import { PgSession } from "../database/pg-session"
import type { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionInputTable, SessionMessageTable } from "./sql"

export { Admitted, Delivery }

const decodePrompt = Schema.decodeUnknownSync(Prompt)
const encodePrompt = Schema.encodeSync(Prompt)

type InputRow = {
  readonly id: string
  readonly session_id: string
  readonly admitted_seq: number
  readonly prompt: unknown
  readonly delivery: Delivery
  readonly promoted_seq: number | null
  readonly time_created: number
}

const fromRow = (row: InputRow): Admitted =>
  Admitted.make({
    admittedSeq: row.admitted_seq,
    id: SessionMessage.ID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    prompt: decodePrompt(row.prompt),
    delivery: row.delivery,
    timeCreated: DateTime.makeUnsafe(row.time_created),
    ...(row.promoted_seq === null ? {} : { promotedSeq: row.promoted_seq }),
  })

const asInputRow = (row: typeof SessionInputTable.$inferSelect | PgSession.Row) =>
  row as unknown as InputRow

export const find = Effect.fn("SessionInput.find")(function* (database: Database.Interface, id: SessionMessage.ID) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const row = yield* PgSession.sessionInputFind(scope, id)
    return row === undefined ? undefined : fromRow(asInputRow(row))
  }
  const db = database.db
  const row = yield* db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get().pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()("SessionInput.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

export const admit = Effect.fn("SessionInput.admit")(function* (
  database: Database.Interface,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) {
  const existing = yield* find(database, input.id)
  if (existing !== undefined) return existing
  const timestamp = yield* DateTime.now
  return yield* events
    .publish(SessionEvent.PromptAdmitted, {
      messageID: input.id,
      sessionID: input.sessionID,
      timestamp,
      prompt: input.prompt,
      delivery: input.delivery,
    })
    .pipe(
      Effect.flatMap((event) =>
        event.durable === undefined
          ? Effect.die("Prompt admission event is missing aggregate sequence")
          : Effect.succeed(
              Admitted.make({
                admittedSeq: event.durable.seq,
                id: input.id,
                sessionID: input.sessionID,
                prompt: input.prompt,
                delivery: input.delivery,
                timeCreated: timestamp,
              }),
            ),
      ),
      Effect.catchDefect((defect) =>
        find(database, input.id).pipe(
          Effect.flatMap((stored) => (stored ? Effect.succeed(stored) : Effect.die(defect))),
        ),
      ),
    )
})

export const projectAdmitted = Effect.fn("SessionInput.projectAdmitted")(function* (
  database: Database.Interface,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const message = yield* PgSession.getSessionMessage(scope, { id: input.id })
    if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    const stored = yield* PgSession.sessionInputInsert(scope, {
      id: input.id,
      sessionID: input.sessionID,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      admittedSeq: input.admittedSeq,
      timeCreated: DateTime.toEpochMillis(input.timeCreated),
    })
    if (!stored) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }
  const db = database.db
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, input.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const stored = yield* db
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      admitted_seq: input.admittedSeq,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .onConflictDoNothing()
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectPrompted = Effect.fn("SessionInput.projectPrompted")(function* (
  database: Database.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
    readonly promotedSeq: number
  },
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const updated = yield* PgSession.sessionInputPrompt(scope, {
      id: input.id,
      sessionID: input.sessionID,
      promotedSeq: input.promotedSeq,
    })
    if (updated) {
      const stored = fromRow(asInputRow(updated))
      if (!matchesProjection(stored, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
      return
    }
    const stored = yield* find(database, input.id)
    if (stored) {
      if (!matchesProjection(stored, input) || stored.promotedSeq !== input.promotedSeq)
        return yield* Effect.die(new LifecycleConflict({ id: input.id }))
      return
    }
    yield* PgSession.sessionInputInsert(scope, {
      id: input.id,
      sessionID: input.sessionID,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      admittedSeq: input.promotedSeq,
      promotedSeq: input.promotedSeq,
      timeCreated: DateTime.toEpochMillis(input.timeCreated),
    })
    return
  }
  const db = database.db
  const updated = yield* db
    .update(SessionInputTable)
    .set({ promoted_seq: input.promotedSeq })
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        isNull(SessionInputTable.promoted_seq),
      ),
    )
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (updated) {
    const stored = fromRow(updated)
    if (!matchesProjection(stored, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  const stored = yield* find(database, input.id)
  if (stored) {
    if (!matchesProjection(stored, input) || stored.promotedSeq !== input.promotedSeq)
      return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  yield* db
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      admitted_seq: input.promotedSeq,
      promoted_seq: input.promotedSeq,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .run()
    .pipe(Effect.orDie)
})

export const hasPending = Effect.fn("SessionInput.hasPending")(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const rows = yield* PgSession.sessionInputPending(scope, { sessionID, delivery, limit: 1 })
    return rows.length > 0
  }
  const db = database.db
  const row = yield* db
    .select({ id: SessionInputTable.id })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, delivery),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export const equivalent = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) => input.delivery === expected.delivery && matchesPrompt(input, expected)

const matchesPrompt = (input: Admitted, expected: { readonly sessionID: SessionSchema.ID; readonly prompt: Prompt }) =>
  input.sessionID === expected.sessionID &&
  JSON.stringify(encodePrompt(input.prompt)) === JSON.stringify(encodePrompt(expected.prompt))

const matchesProjection = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) =>
  equivalent(input, expected) &&
  DateTime.toEpochMillis(input.timeCreated) === DateTime.toEpochMillis(expected.timeCreated)

const publish = Effect.fn("SessionInput.publish")(function* (
  database: Database.Interface,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<InputRow>,
) {
  for (const row of rows) {
    const id = SessionMessage.ID.make(row.id)
    yield* events
      .publish(SessionEvent.Prompted, {
        sessionID,
        timestamp: DateTime.makeUnsafe(row.time_created),
        messageID: id,
        prompt: decodePrompt(row.prompt),
        delivery: row.delivery,
      })
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? find(database, id).pipe(
                Effect.flatMap((stored) => (stored?.promotedSeq === undefined ? Effect.die(defect) : Effect.void)),
              )
            : Effect.die(defect),
        ),
      )
  }
  return rows.length
})

export const promoteSteers = Effect.fn("SessionInput.promoteSteers")(function* (
  database: Database.Interface,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  cutoff: number,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const rows = yield* PgSession.sessionInputPending(scope, {
      sessionID,
      delivery: "steer",
      cutoff,
    })
    return yield* publish(database, events, sessionID, rows.map(asInputRow))
  }
  const db = database.db
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "steer"),
        lte(SessionInputTable.admitted_seq, cutoff),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  return yield* publish(database, events, sessionID, rows.map(asInputRow))
})

export const promoteNextQueued = Effect.fn("SessionInput.promoteNextQueued")(function* (
  database: Database.Interface,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const rows = yield* PgSession.sessionInputPending(scope, {
      sessionID,
      delivery: "queue",
      limit: 1,
    })
    return rows.length === 0
      ? false
      : yield* publish(database, events, sessionID, rows.map(asInputRow)).pipe(Effect.as(true))
  }
  const db = database.db
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "queue"),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row === undefined
    ? false
    : yield* publish(database, events, sessionID, [asInputRow(row)]).pipe(Effect.as(true))
})
