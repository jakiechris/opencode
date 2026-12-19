export * as SessionTodo from "./todo"

import { asc, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { SessionTodo, SessionTodoInfo } from "@opencode-ai/schema/session-todo"
import { Database } from "../database/database"
import { PgScope } from "../database/pg-scope"
import { PgSession } from "../database/pg-session"
import { EventV2 } from "../event"
import { SessionSchema } from "./schema"
import { TodoTable } from "./sql"

export const Info = SessionTodoInfo
export type Info = typeof Info.Type

export const Event = SessionTodo.Event

export interface Interface {
  readonly update: (input: {
    readonly sessionID: SessionSchema.ID
    readonly todos: ReadonlyArray<Info>
  }) => Effect.Effect<void>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Info>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionTodo") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const isPg = database.storage === "postgres"
    const events = yield* EventV2.Service

    const update = Effect.fn("SessionTodo.update")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly todos: ReadonlyArray<Info>
    }) {
      if (isPg) {
        yield* PgScope.transaction(
          database,
          Effect.gen(function* () {
            const scope = yield* PgScope.accessWith(database)
            yield* PgSession.replaceTodos(
              scope,
              input.sessionID,
              input.todos.map((todo, position) => ({
                content: todo.content,
                status: todo.status,
                priority: todo.priority,
                position,
              })),
            )
          }),
        )
      } else {
        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.delete(TodoTable).where(eq(TodoTable.session_id, input.sessionID)).run()
              if (input.todos.length === 0) return
              yield* tx
                .insert(TodoTable)
                .values(
                  input.todos.map((todo, position) => ({
                    session_id: input.sessionID,
                    content: todo.content,
                    status: todo.status,
                    priority: todo.priority,
                    position,
                  })),
                )
                .run()
            }),
          )
          .pipe(Effect.orDie)
      }
      yield* events.publish(Event.Updated, input)
    })

    const get = Effect.fn("SessionTodo.get")(function* (sessionID: SessionSchema.ID) {
      if (isPg) {
        const scope = yield* PgScope.accessWith(database)
        const rows = yield* PgSession.listTodos(scope, sessionID)
        return rows.map((row) => ({
          content: row.content as string,
          status: row.status as Info["status"],
          priority: row.priority as Info["priority"],
        }))
      }
      const rows = yield* db
        .select()
        .from(TodoTable)
        .where(eq(TodoTable.session_id, sessionID))
        .orderBy(asc(TodoTable.position))
        .all()
        .pipe(Effect.orDie)
      return rows.map((row) => ({
        content: row.content,
        status: row.status,
        priority: row.priority,
      }))
    })

    return Service.of({ update, get })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(EventV2.defaultLayer), Layer.provide(Database.defaultLayer))
