export * as SessionProjector from "./projector"

import { and, desc, eq, gt, or, sql } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { PgScope } from "../database/pg-scope"
import { PgSession } from "../database/pg-session"
import { PgTenant } from "../database/pg-tenant"
import { PgWorkspace } from "../database/pg-workspace"
import { PgToolRun } from "../database/pg-tool-run"
import { PgExecutionLease } from "../database/pg-execution-lease"
import { instanceID } from "../runtime-id"
import { EventV2 } from "../event"
import { LayerNode } from "../effect/layer-node"
import { SessionEvent } from "./event"
import { SessionV1 } from "../v1/session"
import { WorkspaceTable } from "../control-plane/workspace.sql"
import { SessionMessage } from "./message"
import { SessionMessageUpdater } from "./message-updater"
import { SessionInput } from "./input"
import { WorkspaceV2 } from "../workspace"
import { SessionContextEpoch } from "./context-epoch"
import { MessageTable, PartTable, SessionInputTable, SessionMessageTable, SessionTable } from "./sql"
import type { DeepMutable } from "../schema"
import { SessionMessageID } from "./message-id"
import { SessionSchema } from "./schema"

type DatabaseService = Database.Interface["db"]

type StoredMessageRow = {
  readonly id: string
  readonly session_id: string
  readonly type: SessionMessage.Message["type"]
  readonly data: Record<string, unknown>
  readonly seq: number
}

const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Message)
const encodeMessage = Schema.encodeSync(SessionMessage.Message)

export class SessionAlreadyProjected extends Error {}

type Usage = {
  cost: number
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  }
}

function usage(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"] | unknown): Usage | undefined {
  if (typeof part !== "object" || part === null) return undefined
  const value = part as Record<string, unknown>
  if (value.type !== "step-finish") return undefined
  if (!("cost" in value) || !("tokens" in value)) return undefined
  return { cost: value.cost as Usage["cost"], tokens: value.tokens as Usage["tokens"] }
}

function sessionRow(info: SessionV1.SessionInfo): typeof SessionTable.$inferInsert {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID ?? null,
    parent_id: info.parentID,
    slug: info.slug,
    directory: info.directory,
    path: info.path,
    title: info.title,
    agent: info.agent,
    model: info.model,
    version: info.version,
    share_url: info.share?.url,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs ? [...info.summary.diffs] : undefined,
    metadata: PgTenant.sanitizeMetadata(info.metadata),
    cost: info.cost ?? 0,
    tokens_input: (info.tokens ?? { input: 0 }).input,
    tokens_output: (info.tokens ?? { output: 0 }).output,
    tokens_reasoning: (info.tokens ?? { reasoning: 0 }).reasoning,
    tokens_cache_read: (info.tokens ?? { cache: { read: 0 } }).cache.read,
    tokens_cache_write: (info.tokens ?? { cache: { write: 0 } }).cache.write,
    revert: info.revert ? { ...info.revert, messageID: SessionMessageID.ID.make(info.revert.messageID) } : null,
    permission: info.permission ? [...info.permission] : undefined,
    prompt_profile: info.promptProfile,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function messageData(
  info: (typeof SessionV1.Event.MessageUpdated.Type)["data"]["info"],
): typeof MessageTable.$inferInsert.data {
  const { id: _, sessionID: __, ...rest } = info
  return rest as DeepMutable<typeof rest>
}

function partData(part: (typeof SessionV1.Event.PartUpdated.Type)["data"]["part"]): typeof PartTable.$inferInsert.data {
  const { id: _, messageID: __, sessionID: ___, ...rest } = part
  return rest as DeepMutable<typeof rest>
}

function applyUsage(
  database: Database.Interface,
  sessionID: string,
  value: Usage,
  sign = 1,
) {
  if (database.storage === "postgres") {
    return Effect.gen(function* () {
      const scope = yield* PgScope.accessWith(database)
      yield* PgSession.applyUsage(scope, sessionID, value, sign)
    })
  }
  const db = database.db
  return db
    .update(SessionTable)
    .set({
      cost: sql`${SessionTable.cost} + ${value.cost * sign}`,
      tokens_input: sql`${SessionTable.tokens_input} + ${value.tokens.input * sign}`,
      tokens_output: sql`${SessionTable.tokens_output} + ${value.tokens.output * sign}`,
      tokens_reasoning: sql`${SessionTable.tokens_reasoning} + ${value.tokens.reasoning * sign}`,
      tokens_cache_read: sql`${SessionTable.tokens_cache_read} + ${value.tokens.cache.read * sign}`,
      tokens_cache_write: sql`${SessionTable.tokens_cache_write} + ${value.tokens.cache.write * sign}`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID as SessionSchema.ID))
    .run()
    .pipe(Effect.orDie)
}

function run(database: Database.Interface, event: SessionEvent.Event) {
  if (database.storage === "postgres") {
    return Effect.gen(function* () {
      const scope = yield* PgScope.accessWith(database)
      const decodeRow = (row: PgSession.Row) =>
        decodeMessage({ ...(row.data as Record<string, unknown>), id: row.id, type: row.type } as SessionMessage.Message)
      const updateMessage = (message: SessionMessage.Message) => {
        if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
        const encoded = encodeMessage(message)
        const { id, type, ...data } = encoded
        return PgSession.updateSessionMessage(scope, {
          id,
          sessionID: event.data.sessionID,
          type,
          timeCreated: DateTime.toEpochMillis(message.time.created),
          data,
        })
      }
      const appendMessage = (message: SessionMessage.Message) => insertMessage(database, event, message)
      const adapter: SessionMessageUpdater.Adapter = {
        getCurrentAssistant() {
          return Effect.gen(function* () {
            const row = yield* PgSession.getLatestSessionMessage(scope, {
              sessionID: event.data.sessionID,
              type: "assistant",
            })
            if (!row) return
            const message = decodeRow(row)
            return message.type === "assistant" && !message.time.completed ? message : undefined
          })
        },
        getAssistant(messageID) {
          return Effect.gen(function* () {
            const row = yield* PgSession.getSessionMessage(scope, {
              id: messageID,
              sessionID: event.data.sessionID,
            })
            if (!row || row.type !== "assistant") return
            const message = decodeRow(row)
            return message.type === "assistant" ? message : undefined
          })
        },
        getCurrentShell(callID) {
          return Effect.gen(function* () {
            const rows = yield* PgSession.listSessionMessagesByType(scope, {
              sessionID: event.data.sessionID,
              type: "shell",
            })
            return rows
              .map(decodeRow)
              .find((message): message is SessionMessage.Shell => message.type === "shell" && message.callID === callID)
          })
        },
        updateAssistant: updateMessage,
        updateShell: updateMessage,
        appendMessage,
      }
      yield* SessionMessageUpdater.update(adapter, event)
      if (event.type === "session.next.tool.called") {
        const lease = yield* PgExecutionLease.currentLease
        const created = yield* PgSession.sessionTimeCreated(scope, event.data.sessionID)
        yield* PgToolRun.start(scope, {
          id: event.data.callID,
          sessionID: event.data.sessionID,
          sessionTimeCreated: created,
          messageID: event.data.assistantMessageID,
          toolName: event.data.tool,
          ownerID: lease?.owner_id ?? instanceID(),
          leaseEpoch: lease?.lease_epoch ?? 0,
          startedAt: DateTime.toEpochMillis(event.data.timestamp),
        })
        return
      }
      if (event.type === "session.next.tool.progress") {
        yield* PgToolRun.progress(scope, event.data.callID, {
          structured: event.data.structured,
          content: event.data.content,
        })
        return
      }
      if (event.type === "session.next.tool.success") {
        yield* PgToolRun.finish(scope, {
          id: event.data.callID,
          state: "completed",
          completedAt: DateTime.toEpochMillis(event.data.timestamp),
          result: {
            structured: event.data.structured,
            content: event.data.content,
            ...(event.data.outputPaths === undefined ? {} : { outputPaths: event.data.outputPaths }),
            ...(event.data.result === undefined ? {} : { result: event.data.result }),
          },
        })
        return
      }
      if (event.type === "session.next.tool.failed") {
        const message =
          typeof event.data.error === "object" && event.data.error !== null && "message" in event.data.error
            ? String((event.data.error as { message?: unknown }).message)
            : undefined
        yield* PgToolRun.finish(scope, {
          id: event.data.callID,
          state: message === "Tool execution interrupted" ? "interrupted" : "failed",
          completedAt: DateTime.toEpochMillis(event.data.timestamp),
          result: {
            error: event.data.error,
            ...(event.data.result === undefined ? {} : { result: event.data.result }),
          },
        })
        return
      }
    })
  }
  const db = database.db
  return Effect.gen(function* () {
    const decodeRow = (row: StoredMessageRow) =>
      decodeMessage({ ...row.data, id: row.id, type: row.type } as SessionMessage.Message)
    const updateMessage = (message: SessionMessage.Message) => {
      if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
      const encoded = encodeMessage(message)
      const { id, type, ...data } = encoded
      return db
        .update(SessionMessageTable)
        .set({ type, time_created: DateTime.toEpochMillis(message.time.created), data })
        .where(
          and(
            eq(SessionMessageTable.id, SessionMessage.ID.make(id)),
            eq(SessionMessageTable.session_id, event.data.sessionID),
          ),
        )
        .run()
        .pipe(Effect.orDie)
    }
    const appendMessage = (message: SessionMessage.Message) => insertMessage(database, event, message)
    const adapter: SessionMessageUpdater.Adapter = {
      getCurrentAssistant() {
        return Effect.gen(function* () {
          // A newer turn supersedes stale incomplete rows; never resume an older assistant projection.
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "assistant")),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row as unknown as StoredMessageRow)
          return message.type === "assistant" && !message.time.completed ? message : undefined
        })
      },
      getAssistant(messageID) {
        return Effect.gen(function* () {
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.id, messageID),
                eq(SessionMessageTable.session_id, event.data.sessionID),
                eq(SessionMessageTable.type, "assistant"),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          if (!row) return
          const message = decodeRow(row as unknown as StoredMessageRow)
          return message.type === "assistant" ? message : undefined
        })
      },
      getCurrentShell(callID) {
        return Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(SessionMessageTable)
            .where(and(eq(SessionMessageTable.session_id, event.data.sessionID), eq(SessionMessageTable.type, "shell")))
            .orderBy(desc(SessionMessageTable.seq))
            .all()
            .pipe(Effect.orDie)
          return rows
            .map((row) => decodeRow(row as unknown as StoredMessageRow))
            .find((message): message is SessionMessage.Shell => message.type === "shell" && message.callID === callID)
        })
      },
      updateAssistant: updateMessage,
      updateShell: updateMessage,
      appendMessage,
    }
    yield* SessionMessageUpdater.update(adapter, event)
  })
}

function insertMessage(database: Database.Interface, event: SessionEvent.Event, message: SessionMessage.Message) {
  if (event.durable === undefined) return Effect.die("Durable Session event is missing aggregate sequence")
  const encoded = encodeMessage(message)
  const { id, type, ...data } = encoded
  if (database.storage === "postgres") {
    return Effect.gen(function* () {
      const scope = yield* PgScope.accessWith(database)
      yield* PgSession.insertSessionMessage(scope, {
        id,
        sessionID: event.data.sessionID,
        type,
        seq: event.durable!.seq,
        timeCreated: DateTime.toEpochMillis(message.time.created),
        data,
      })
    })
  }
  const db = database.db
  return db
    .insert(SessionMessageTable)
    .values({
      id: SessionMessage.ID.make(id),
      session_id: event.data.sessionID,
      type,
      seq: event.durable.seq,
      time_created: DateTime.toEpochMillis(message.time.created),
      data,
    })
    .run()
    .pipe(Effect.orDie)
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const database = yield* Database.Service
    const db = database.db
    const isPg = database.storage === "postgres"
    yield* events.project(SessionV1.Event.Created, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          const stored = yield* PgSession.insertSession(scope, sessionRow(event.data.info) as Record<string, unknown>)
          if (!stored) return yield* Effect.die(new SessionAlreadyProjected())
          if (event.data.info.workspaceID) {
            yield* PgWorkspace.updateTimeUsed(scope, event.data.info.workspaceID)
          }
          return
        }
        const stored = yield* db
          .insert(SessionTable)
          .values(sessionRow(event.data.info))
          .onConflictDoNothing()
          .returning({ sessionID: SessionTable.id })
          .get()
          .pipe(Effect.orDie)
        if (!stored) return yield* Effect.die(new SessionAlreadyProjected())
        if (event.data.info.workspaceID) {
          yield* db
            .update(WorkspaceTable)
            .set({ time_used: Date.now() })
            .where(eq(WorkspaceTable.id, event.data.info.workspaceID))
            .run()
            .pipe(Effect.orDie)
        }
      }),
    )
    yield* events.project(SessionV1.Event.Updated, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, sessionRow(event.data.info) as Record<string, unknown>)
          return
        }
        yield* db
          .update(SessionTable)
          .set(sessionRow(event.data.info))
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionEvent.Moved, (event) =>
      Effect.gen(function* () {
        const changes = {
          directory: event.data.location.directory,
          path: event.data.subdirectory,
          workspace_id: event.data.location.workspaceID ? WorkspaceV2.ID.make(event.data.location.workspaceID) : null,
          time_updated: DateTime.toEpochMillis(event.data.timestamp),
        }
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, changes)
          yield* SessionContextEpoch.reset(database, event.data.sessionID)
          return
        }
        yield* db
          .update(SessionTable)
          .set(changes)
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* SessionContextEpoch.reset(database, event.data.sessionID)
      }),
    )
    yield* events.project(SessionV1.Event.Deleted, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.deleteSession(scope, event.data.sessionID)
          return
        }
        yield* db.delete(SessionTable).where(eq(SessionTable.id, event.data.sessionID)).run().pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.MessageUpdated, (event) =>
      Effect.gen(function* () {
        const time_created = event.data.info.time.created
        const id = event.data.info.id
        const sessionID = event.data.info.sessionID
        const data = messageData(event.data.info)
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.upsertMessage(scope, { id, sessionID, timeCreated: time_created, data })
          return
        }
        yield* db
          .insert(MessageTable)
          .values({ id, session_id: sessionID, time_created, data })
          .onConflictDoUpdate({ target: MessageTable.id, set: { data } })
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.MessageRemoved, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          const rows = yield* PgSession.partsByMessage(scope, {
            messageID: event.data.messageID,
            sessionID: event.data.sessionID,
          })
          for (const row of rows) {
            const previous = usage(row.data)
            if (previous) yield* applyUsage(database, event.data.sessionID, previous, -1)
          }
          yield* PgSession.deleteMessage(scope, {
            id: event.data.messageID,
            sessionID: event.data.sessionID,
          })
          return
        }
        const rows = yield* db
          .select()
          .from(PartTable)
          .where(and(eq(PartTable.message_id, event.data.messageID), eq(PartTable.session_id, event.data.sessionID)))
          .all()
          .pipe(Effect.orDie)
        for (const row of rows) {
          const previous = usage(row.data)
          if (previous) yield* applyUsage(database, event.data.sessionID, previous, -1)
        }
        yield* db
          .delete(MessageTable)
          .where(and(eq(MessageTable.id, event.data.messageID), eq(MessageTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartRemoved, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          const row = yield* PgSession.getPart(scope, {
            id: event.data.partID,
            sessionID: event.data.sessionID,
          })
          const previous = row && usage(row.data)
          if (previous) yield* applyUsage(database, event.data.sessionID, previous, -1)
          yield* PgSession.deletePart(scope, {
            id: event.data.partID,
            sessionID: event.data.sessionID,
          })
          return
        }
        const row = yield* db
          .select()
          .from(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .get()
          .pipe(Effect.orDie)
        const previous = row && usage(row.data)
        if (previous) yield* applyUsage(database, event.data.sessionID, previous, -1)
        yield* db
          .delete(PartTable)
          .where(and(eq(PartTable.id, event.data.partID), eq(PartTable.session_id, event.data.sessionID)))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionV1.Event.PartUpdated, (event) =>
      Effect.gen(function* () {
        const id = event.data.part.id
        const messageID = event.data.part.messageID
        const sessionID = event.data.part.sessionID
        const data = partData(event.data.part)
        const next = usage(event.data.part)
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          const row = yield* PgSession.getPart(scope, { id, sessionID })
          yield* PgSession.upsertPart(scope, {
            id,
            messageID,
            sessionID,
            timeCreated: event.data.time,
            data,
          })
          const previous = row && usage(row.data)
          if (previous) yield* applyUsage(database, row!.session_id as string, previous, -1)
          if (next) yield* applyUsage(database, sessionID, next)
          return
        }
        const row = yield* db.select().from(PartTable).where(eq(PartTable.id, id)).get().pipe(Effect.orDie)
        yield* db
          .insert(PartTable)
          .values({ id, message_id: messageID, session_id: sessionID, time_created: event.data.time, data })
          .onConflictDoUpdate({ target: PartTable.id, set: { data } })
          .run()
          .pipe(Effect.orDie)
        const previous = row && usage(row.data)
        if (previous) yield* applyUsage(database, row.session_id, previous, -1)
        if (next) yield* applyUsage(database, sessionID, next)
      }),
    )
    yield* events.project(SessionEvent.AgentSwitched, (event) =>
      Effect.gen(function* () {
        const changes = { agent: event.data.agent, time_updated: DateTime.toEpochMillis(event.data.timestamp) }
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, changes)
        } else {
          yield* db
            .update(SessionTable)
            .set(changes)
            .where(eq(SessionTable.id, event.data.sessionID))
            .run()
            .pipe(Effect.orDie)
        }
        yield* run(database, event)
      }),
    )
    yield* events.project(SessionEvent.ModelSwitched, (event) =>
      Effect.gen(function* () {
        const changes = { model: event.data.model, time_updated: DateTime.toEpochMillis(event.data.timestamp) }
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, changes)
        } else {
          yield* db
            .update(SessionTable)
            .set(changes)
            .where(eq(SessionTable.id, event.data.sessionID))
            .run()
            .pipe(Effect.orDie)
        }
        yield* run(database, event)
      }),
    )
    yield* events.project(SessionEvent.Prompted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectPrompted(database, {
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          delivery: event.data.delivery,
          timeCreated: event.data.timestamp,
          promotedSeq: event.durable.seq,
        })
        yield* run(database, event)
      }),
    )
    yield* events.project(SessionEvent.PromptAdmitted, (event) =>
      Effect.gen(function* () {
        if (event.durable === undefined) return yield* Effect.die("Durable Session event is missing aggregate sequence")
        yield* SessionInput.projectAdmitted(database, {
          admittedSeq: event.durable.seq,
          id: event.data.messageID,
          sessionID: event.data.sessionID,
          prompt: event.data.prompt,
          delivery: event.data.delivery,
          timeCreated: event.data.timestamp,
        })
      }),
    )
    yield* events.project(SessionEvent.ContextUpdated, (event) => run(database, event))
    yield* events.project(SessionEvent.Synthetic, (event) => run(database, event))
    yield* events.project(SessionEvent.Shell.Started, (event) => run(database, event))
    yield* events.project(SessionEvent.Shell.Ended, (event) => run(database, event))
    yield* events.project(SessionEvent.Step.Started, (event) => run(database, event))
    yield* events.project(SessionEvent.Step.Ended, (event) => run(database, event))
    yield* events.project(SessionEvent.Step.Failed, (event) => run(database, event))
    yield* events.project(SessionEvent.Text.Started, (event) => run(database, event))
    yield* events.project(SessionEvent.Text.Ended, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Input.Started, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Input.Ended, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Called, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Progress, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Success, (event) => run(database, event))
    yield* events.project(SessionEvent.Tool.Failed, (event) => run(database, event))
    yield* events.project(SessionEvent.Reasoning.Started, (event) => run(database, event))
    yield* events.project(SessionEvent.Reasoning.Ended, (event) => run(database, event))
    // yield* events.project(SessionEvent.Retried, (event) => run(database, event))
    yield* events.project(SessionEvent.Compaction.Ended, (event) => run(database, event))
    yield* events.project(SessionEvent.RevertEvent.Staged, (event) =>
      Effect.gen(function* () {
        const changes = {
          revert: { ...event.data.revert, files: event.data.revert.files ? [...event.data.revert.files] : undefined },
          time_updated: DateTime.toEpochMillis(event.data.timestamp),
        }
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, changes)
          return
        }
        yield* db
          .update(SessionTable)
          .set(changes)
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionEvent.RevertEvent.Cleared, (event) =>
      Effect.gen(function* () {
        const changes = { revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) }
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          yield* PgSession.updateSession(scope, event.data.sessionID, changes)
          return
        }
        yield* db
          .update(SessionTable)
          .set(changes)
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
    )
    yield* events.project(SessionEvent.RevertEvent.Committed, (event) =>
      Effect.gen(function* () {
        if (isPg) {
          const scope = yield* PgScope.accessWith(database)
          const boundary = yield* PgSession.sessionMessageSeq(scope, {
            sessionID: event.data.sessionID,
            id: event.data.messageID,
          })
          if (boundary === undefined)
            return yield* Effect.die(`Revert boundary message not found: ${event.data.messageID}`)
          yield* PgSession.deleteSessionMessagesAfter(scope, event.data.sessionID, boundary)
          yield* PgSession.sessionInputDeleteAfter(scope, event.data.sessionID, boundary)
          yield* PgSession.updateSession(scope, event.data.sessionID, {
            revert: null,
            time_updated: DateTime.toEpochMillis(event.data.timestamp),
          })
          yield* SessionContextEpoch.reset(database, event.data.sessionID)
          return
        }
        const boundary = yield* db
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, event.data.sessionID),
              eq(SessionMessageTable.id, event.data.messageID),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!boundary) return yield* Effect.die(`Revert boundary message not found: ${event.data.messageID}`)
        yield* db
          .delete(SessionMessageTable)
          .where(
            and(eq(SessionMessageTable.session_id, event.data.sessionID), gt(SessionMessageTable.seq, boundary.seq)),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .delete(SessionInputTable)
          .where(
            and(
              eq(SessionInputTable.session_id, event.data.sessionID),
              or(gt(SessionInputTable.admitted_seq, boundary.seq), gt(SessionInputTable.promoted_seq, boundary.seq)),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionTable)
          .set({ revert: null, time_updated: DateTime.toEpochMillis(event.data.timestamp) })
          .where(eq(SessionTable.id, event.data.sessionID))
          .run()
          .pipe(Effect.orDie)
        yield* SessionContextEpoch.reset(database, event.data.sessionID)
      }),
    )
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(EventV2.defaultLayer), Layer.provide(Database.defaultLayer))
export const node = LayerNode.make(layer, [EventV2.node, Database.node])
