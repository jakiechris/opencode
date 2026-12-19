export * as SessionRevert from "./revert"

import { and, asc, eq, gt } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "../database/database"
import { PgScope } from "../database/pg-scope"
import { PgSession } from "../database/pg-session"
import { EventV2 } from "../event"
import { RelativePath } from "../schema"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable } from "./sql"

export class MessageNotFoundError extends Schema.TaggedErrorClass<MessageNotFoundError>()(
  "Session.MessageNotFoundError",
  {
    sessionID: SessionSchema.ID,
    messageID: SessionMessage.ID,
  },
) {}

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
}

const plan = Effect.fn("SessionRevert.plan")(function* (input: BoundaryInput) {
  const database = yield* Database.Service
  const decode = Schema.decodeUnknownEffect(SessionMessage.Message)
  if (database.storage === "postgres") {
    const scope = yield* PgScope.accessWith(database)
    const boundarySeq = yield* PgSession.sessionMessageSeq(scope, {
      sessionID: input.sessionID,
      id: input.messageID,
    })
    if (boundarySeq === undefined) return yield* new MessageNotFoundError(input)
    const rows = yield* PgSession.listSessionMessagesByType(scope, {
      sessionID: input.sessionID,
      type: "assistant",
    })
    const files = new Map<RelativePath, string>()
    for (const row of rows.toSorted((a, b) => Number(a.seq) - Number(b.seq))) {
      if (Number(row.seq) <= boundarySeq) continue
      const message = yield* decode({
        ...(row.data as Record<string, unknown>),
        id: row.id,
        type: row.type,
      } as SessionMessage.Message).pipe(Effect.orDie)
      if (message.type !== "assistant" || !message.snapshot?.start) continue
      for (const file of message.snapshot.files ?? [])
        if (!files.has(file)) files.set(file, message.snapshot.start)
    }
    return files
  }
  const db = database.db
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gt(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, string>()
  for (const row of rows) {
    const message = yield* decode({ ...row.data, id: row.id, type: row.type }).pipe(Effect.orDie)
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? [])
      if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return files
})

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  readonly session: SessionSchema.Info
  readonly messageID: SessionMessage.ID
  readonly files?: boolean
}) {
  const events = yield* EventV2.Service
  const next = yield* plan({ sessionID: input.session.id, messageID: input.messageID })
  const restore = new Map<RelativePath, string>()
  const revert = {
    messageID: input.messageID,
    snapshot: undefined,
    diff: "",
    files: [],
  } satisfies SessionSchema.Info["revert"]
  yield* events.publish(SessionEvent.RevertEvent.Staged, {
    sessionID: input.session.id,
    timestamp: yield* DateTime.now,
    revert,
  })
  return revert
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  const events = yield* EventV2.Service
  yield* events.publish(SessionEvent.RevertEvent.Cleared, {
    sessionID: session.id,
    timestamp: yield* DateTime.now,
  })
})

export const commit = Effect.fn("SessionRevert.commit")(function* (session: SessionSchema.Info) {
  if (!session.revert) return
  const events = yield* EventV2.Service
  yield* events.publish(SessionEvent.RevertEvent.Committed, {
    sessionID: session.id,
    messageID: session.revert.messageID,
    timestamp: yield* DateTime.now,
  })
})
