import { and, asc, desc, eq, gt, gte, ne, or } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Database } from "../database/database"
import { PgScope } from "../database/pg-scope"
import { PgSession } from "../database/pg-session"
import { MessageDecodeError } from "./error"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionContextEpochTable, SessionMessageTable } from "./sql"

const decode = Schema.decodeUnknownEffect(SessionMessage.Message)

export const latestCompaction = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    return yield* PgSession.latestCompaction(scope, sessionID)
  }
  const db = database.db
  return yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "compaction")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
})

const messageRows = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  compaction: { readonly seq: number } | undefined,
  baselineSeq?: number,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    return yield* PgSession.historyRows(scope, sessionID, { compaction, baselineSeq })
  }
  const db = database.db
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        compaction
          ? or(
              gte(SessionMessageTable.seq, compaction.seq),
              baselineSeq === undefined
                ? undefined
                : and(eq(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
            )
          : undefined,
        baselineSeq === undefined
          ? undefined
          : or(ne(SessionMessageTable.type, "system"), gt(SessionMessageTable.seq, baselineSeq)),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows
})

type MessageRow = {
  readonly id: string
  readonly session_id: string
  readonly type: SessionMessage.Message["type"]
  readonly data: Record<string, unknown>
}

const decodeMessageRow = (row: MessageRow) =>
  decode({ ...row.data, id: row.id, type: row.type } as SessionMessage.Message).pipe(
    Effect.mapError(
      () =>
        new MessageDecodeError({
          sessionID: SessionSchema.ID.make(row.session_id),
          messageID: SessionMessage.ID.make(row.id),
        }),
    ),
  )

export const load = Effect.fn("SessionHistory.load")(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
) {
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const [epoch, compaction] = yield* Effect.all(
      [PgSession.contextEpochGet(scope, sessionID), PgSession.latestCompaction(scope, sessionID)],
      { concurrency: "unbounded" },
    )
    const rows = yield* PgSession.historyRows(scope, sessionID, {
      compaction,
      baselineSeq: epoch?.baseline_seq as number | undefined,
    })
    return yield* Effect.forEach(rows as unknown as MessageRow[], decodeMessageRow)
  }
  const db = database.db
  const [epoch, compaction] = yield* Effect.all(
    [
      db
        .select({ baselineSeq: SessionContextEpochTable.baseline_seq })
        .from(SessionContextEpochTable)
        .where(eq(SessionContextEpochTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie),
      latestCompaction(database, sessionID),
    ],
    { concurrency: "unbounded" },
  )
  const rows = (yield* messageRows(database, sessionID, compaction, epoch?.baselineSeq)) as unknown as MessageRow[]
  return yield* Effect.forEach(rows, decodeMessageRow)
})

export const loadForRunner = Effect.fn("SessionHistory.loadForRunner")(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
) {
  return (yield* entriesForRunner(database, sessionID, baselineSeq)).map((entry) => entry.message)
})

export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  database: Database.Interface,
  sessionID: SessionSchema.ID,
  baselineSeq: number,
) {
  const rows = yield* messageRows(
    database,
    sessionID,
    yield* latestCompaction(database, sessionID),
    baselineSeq,
  )
  const list = rows as unknown as (MessageRow & { readonly seq: number })[]
  return yield* Effect.forEach(list, (row) =>
    decodeMessageRow(row).pipe(Effect.map((message) => ({ seq: row.seq, message }))),
  )
})

export * as SessionHistory from "./history"
