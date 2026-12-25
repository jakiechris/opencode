export * as PgQuestion from "./pg-question"

import { Effect } from "effect"
import { PgScope } from "./pg-scope"

const NOW = `(extract(epoch from clock_timestamp()) * 1000)::bigint`

export interface QuestionRow {
  id: string
  session_id: string
  questions: unknown
  tool: unknown
  state: "pending" | "answered" | "rejected" | "cancelled" | "expired"
  answers: unknown
}

const normalize = (row: QuestionRow): QuestionRow => ({
  ...row,
  questions: PgScope.parseJson(row.questions),
  tool: PgScope.parseJson(row.tool),
  answers: PgScope.parseJson(row.answers),
})

export const ask = (
  scope: PgScope.Scope,
  input: {
    id: string
    sessionID: string
    sessionTimeCreated: number
    questions: unknown
    tool?: unknown
    ownerID: string
    leaseEpoch?: number
  },
) =>
  PgScope.execute(
    scope,
    `INSERT INTO ${PgScope.table(scope, "ns_session_question")}
       (app_id, user_id, id, session_id, session_time_created, questions, tool,
        owner_id, owner_lease_epoch, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, 'pending', ${NOW}, ${NOW})`,
    [
      scope.tenant.app_id,
      scope.tenant.user_id,
      input.id,
      input.sessionID,
      input.sessionTimeCreated,
      PgScope.json(input.questions),
      PgScope.json(input.tool ?? null),
      input.ownerID,
      input.leaseEpoch ?? null,
    ],
  )

export const get = (scope: PgScope.Scope, id: string) =>
  PgScope.one<QuestionRow>(
    scope,
    `SELECT id, session_id, questions, tool, state, answers
     FROM ${PgScope.table(scope, "ns_session_question")}
     WHERE app_id = $1 AND user_id = $2 AND id = $3`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const reply = (scope: PgScope.Scope, id: string, answers: unknown) =>
  PgScope.one<QuestionRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_question")}
     SET state = 'answered', answers = $4::jsonb, responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND state = 'pending'
     RETURNING id, session_id, questions, tool, state, answers`,
    [scope.tenant.app_id, scope.tenant.user_id, id, PgScope.json(answers)],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const reject = (scope: PgScope.Scope, id: string) =>
  PgScope.one<QuestionRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_question")}
     SET state = 'rejected', responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND id = $3 AND state = 'pending'
     RETURNING id, session_id, questions, tool, state, answers`,
    [scope.tenant.app_id, scope.tenant.user_id, id],
  ).pipe(Effect.map((row) => (row ? normalize(row) : undefined)))

export const cancelPending = (scope: PgScope.Scope, sessionID: string) =>
  PgScope.rows<QuestionRow>(
    scope,
    `UPDATE ${PgScope.table(scope, "ns_session_question")}
     SET state = 'cancelled', responded_at = ${NOW}, updated_at = ${NOW}
     WHERE app_id = $1 AND user_id = $2 AND session_id = $3 AND state = 'pending'
     RETURNING id, session_id, questions, tool, state, answers`,
    [scope.tenant.app_id, scope.tenant.user_id, sessionID],
  ).pipe(Effect.map((rows) => rows.map(normalize)))

export const list = (scope: PgScope.Scope) =>
  PgScope.rows<QuestionRow>(
    scope,
    `SELECT id, session_id, questions, tool, state, answers
     FROM ${PgScope.table(scope, "ns_session_question")}
     WHERE app_id = $1 AND user_id = $2 AND state = 'pending'
     ORDER BY created_at ASC`,
    [scope.tenant.app_id, scope.tenant.user_id],
  ).pipe(Effect.map((rows) => rows.map(normalize)))
