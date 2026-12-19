import { Data, Effect, Schema } from "effect"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { PgLegacy } from "@opencode-ai/core/database/pg-legacy"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { SessionTable, MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "./session"
import { SessionID } from "./schema"
import { relative, resolve } from "path"

const decodeMessageInfo = Schema.decodeUnknownSync(SessionV1.Info)
const decodePart = Schema.decodeUnknownSync(SessionV1.Part)

type Db = Database.Interface["db"]

export type ImportSessionInput = {
  /** Session info in the export/import shape (GET /session/:id output). */
  info: unknown
  /** Messages with parts, in the export/import shape (GET /session/:id/messages output). */
  messages: ReadonlyArray<{ info: unknown; parts: readonly unknown[] }>
  projectID: string
  directory: string
  worktree: string
}

/** Incremental import rejected the request because `offset` didn't match the session's message count. */
export class OffsetMismatchError extends Data.TaggedError("OffsetMismatchError")<{
  readonly expected: number
  readonly got: number
}> {}

/** PostgreSQL import rejected a timestamp that is invalid or outside the request's time window. */
export class ImportTimeRangeError extends Data.TaggedError("ImportTimeRangeError")<{
  readonly detail: string
}> {}

const toRow = (input: ImportSessionInput) =>
  Session.toRow(
    Schema.decodeUnknownSync(Session.Info)({
      ...(input.info as Record<string, unknown>),
      projectID: input.projectID,
      directory: input.directory,
      path: relative(resolve(input.worktree), input.directory).replaceAll("\\", "/"),
    }) as Session.Info,
  )

const upsertSession = (db: Db, row: ReturnType<typeof toRow>) =>
  db
    .insert(SessionTable)
    .values(row)
    .onConflictDoUpdate({
      target: SessionTable.id,
      set: { project_id: row.project_id, directory: row.directory, path: row.path },
    })
    .run()
    .pipe(Effect.orDie)

const insertMessagesAndParts = (db: Db, sessionID: SessionID, messages: ImportSessionInput["messages"]) =>
  Effect.gen(function* () {
    for (const msg of messages) {
      const msgInfo = decodeMessageInfo(msg.info) as SessionV1.Info
      const { id, sessionID: _sessionID, ...msgData } = msgInfo
      yield* db
        .insert(MessageTable)
        .values({
          id,
          session_id: sessionID,
          time_created: msgInfo.time?.created ?? Date.now(),
          data: msgData as never,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      for (const part of msg.parts) {
        const partInfo = decodePart(part) as SessionV1.Part
        const { id: partId, sessionID: _s, messageID, ...partData } = partInfo
        yield* db
          .insert(PartTable)
          .values({
            id: partId,
            message_id: messageID,
            session_id: sessionID,
            data: partData,
          })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
      }
    }
  })

type DecodedImportMessage = {
  readonly id: string
  readonly timeCreated: number
  readonly data: unknown
  readonly parts: ReadonlyArray<{ readonly id: string; readonly messageID: string; readonly data: unknown }>
}

const decodeImportMessages = (messages: ImportSessionInput["messages"]): DecodedImportMessage[] =>
  messages.map((msg) => {
    const msgInfo = decodeMessageInfo(msg.info) as SessionV1.Info
    const { id, sessionID: _sessionID, ...msgData } = msgInfo
    return {
      id,
      timeCreated: msgInfo.time?.created ?? Date.now(),
      data: msgData,
      parts: msg.parts.map((part) => {
        const partInfo = decodePart(part) as SessionV1.Part
        const { id: partId, sessionID: _s, messageID, ...partData } = partInfo
        return { id: partId, messageID, data: partData }
      }),
    }
  })

const validateImportPg = (
  scope: PgScope.Scope,
  row: ReturnType<typeof toRow>,
  messages: ReadonlyArray<DecodedImportMessage>,
) =>
  Effect.gen(function* () {
    const check = (value: unknown, field: string) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        return new ImportTimeRangeError({
          detail: `${field} must be a non-negative integer UTC epoch millisecond timestamp`,
        })
      }
      if (value < scope.window.timeFrom || value >= scope.window.timeTo) {
        return new ImportTimeRangeError({
          detail: `${field} is outside the requested time range; supply time_from/time_to covering the imported data`,
        })
      }
      return undefined
    }
    const sessionError =
      check(row.time_created, "session.time_created") ?? check(row.time_updated, "session.time_updated")
    if (sessionError) return yield* sessionError
    for (const message of messages) {
      const error = check(message.timeCreated, `message ${message.id} time.created`)
      if (error) return yield* error
    }
  })

const insertMessagesAndPartsPg = (
  scope: PgScope.Scope,
  sessionID: SessionID,
  messages: ReadonlyArray<DecodedImportMessage>,
) =>
  Effect.gen(function* () {
    for (const msg of messages) {
      yield* PgLegacy.insertLegacyMessage(scope, {
        id: msg.id,
        sessionID,
        timeCreated: msg.timeCreated,
        data: msg.data,
      })
      for (const part of msg.parts) {
        yield* PgLegacy.insertLegacyPart(scope, {
          id: part.id,
          messageID: part.messageID,
          sessionID,
          timeCreated: msg.timeCreated,
          data: part.data,
        })
      }
    }
  })

/**
 * Restore a session from exported data by inserting the session row, then all
 * message and part rows directly into the business tables.
 *
 * Shared by the `opencode import` CLI command and the HTTP `POST /session/import`
 * endpoint. The session's project binding is overridden to the current project,
 * mirroring CLI behavior: the imported session always lives in the project it is
 * restored into.
 */
export const restoreSessionData = Effect.fn("Session.restoreSessionData")(function* (input: ImportSessionInput) {
  const database = yield* Database.Service
  const row = toRow(input)
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const messages = decodeImportMessages(input.messages)
    yield* validateImportPg(scope, row, messages)
    yield* PgLegacy.upsertSessionRow(scope, row as unknown as Record<string, unknown>).pipe(Effect.orDie)
    yield* PgScope.transaction(
      database,
      Effect.gen(function* () {
        const tx = yield* PgScope.accessWith(database)
        yield* insertMessagesAndPartsPg(tx, row.id, messages)
      }),
    ).pipe(Effect.orDie)
    return row.id
  }
  const { db } = database
  yield* upsertSession(db, row)
  yield* db.transaction(() => insertMessagesAndParts(db, row.id, input.messages)).pipe(Effect.orDie)
  return row.id
})

/**
 * Incremental import: `offset` must equal the session's current message count
 * (0 for a fresh session), which guarantees messages land in order. Rejects
 * with OffsetMismatchError otherwise and stores nothing. The session row is
 * only upserted on the first call (offset 0).
 */
export const importMessagesAt = Effect.fn("Session.importMessagesAt")(function* (input: ImportSessionInput & {
  offset: number
}) {
  const database = yield* Database.Service
  const row = toRow(input)
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const expected = yield* PgLegacy.countMessages(scope, row.id).pipe(Effect.orDie)
    if (input.offset !== expected) {
      return yield* new OffsetMismatchError({ expected, got: input.offset })
    }
    const messages = decodeImportMessages(input.messages)
    yield* validateImportPg(scope, row, messages)
    if (input.offset === 0) {
      yield* PgLegacy.upsertSessionRow(scope, row as unknown as Record<string, unknown>).pipe(Effect.orDie)
    }
    yield* PgScope.transaction(
      database,
      Effect.gen(function* () {
        const tx = yield* PgScope.accessWith(database)
        yield* insertMessagesAndPartsPg(tx, row.id, messages)
      }),
    ).pipe(Effect.orDie)
    return row.id
  }
  const { db } = database
  const existing = yield* db
    .select({ n: sql<number>`count(*)` })
    .from(MessageTable)
    .where(eq(MessageTable.session_id, row.id))
    .get()
    .pipe(Effect.orDie)
  const expected = existing?.n ?? 0
  if (input.offset !== expected) {
    return yield* new OffsetMismatchError({ expected, got: input.offset })
  }
  if (input.offset === 0) yield* upsertSession(db, row)
  yield* db.transaction(() => insertMessagesAndParts(db, row.id, input.messages)).pipe(Effect.orDie)
  return row.id
})
