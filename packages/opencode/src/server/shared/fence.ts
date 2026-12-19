import { Database } from "@opencode-ai/core/database/database"
import { PgEvent } from "@opencode-ai/core/database/pg-event"
import { PgScope } from "@opencode-ai/core/database/pg-scope"
import { inArray } from "drizzle-orm"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { Workspace } from "@/control-plane/workspace"
import type { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { Effect } from "effect"

export const HEADER = "x-opencode-sync"
export type State = Record<string, number>

export function load(database: Database.Interface, ids?: string[]) {
  return Effect.gen(function* () {
    if (database.storage === "postgres") {
      const scope = yield* PgScope.accessWith(database)
      const rows = yield* ids?.length
        ? PgEvent.sequencesByAggregates(scope, ids)
        : PgScope.rows<{ aggregate_id: string; seq: number }>(
            scope,
            `SELECT aggregate_id, seq FROM ${PgScope.table(scope, "event_sequence")}
             WHERE app_id = $1 AND user_id = $2`,
            [scope.tenant.app_id, scope.tenant.user_id],
          ).pipe(Effect.orDie)
      return Object.fromEntries(rows.map((row) => [row.aggregate_id, row.seq]))
    }
    const db = database.db
    const rows = yield* (
      ids?.length
        ? db.select().from(EventSequenceTable).where(inArray(EventSequenceTable.aggregate_id, ids)).all()
        : db.select().from(EventSequenceTable).all()
    ).pipe(Effect.orDie)

    return Object.fromEntries(rows.map((row) => [row.aggregate_id, row.seq]))
  })
}

export function diff(prev: State, next: State) {
  const ids = new Set([...Object.keys(prev), ...Object.keys(next)])
  return Object.fromEntries(
    [...ids]
      .map((id) => [id, next[id] ?? -1] as const)
      .filter(([id, seq]) => {
        return (prev[id] ?? -1) !== seq
      }),
  )
}

export function parse(headers: Headers): State | undefined {
  const raw = headers.get(HEADER)
  if (!raw) return

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return
  }

  if (!data || typeof data !== "object") return

  return Object.fromEntries(
    Object.entries(data).filter((entry): entry is [string, number] => {
      return typeof entry[0] === "string" && Number.isInteger(entry[1])
    }),
  )
}

export function wait(workspaceID: WorkspaceV2.ID, state: State, signal?: AbortSignal) {
  return Effect.gen(function* () {
    yield* Effect.logInfo("waiting for state", { workspaceID, state })
    yield* Workspace.Service.use((workspace) => workspace.waitForSync(workspaceID, state, signal))
    yield* Effect.logInfo("state fully synced", { workspaceID, state })
  })
}
