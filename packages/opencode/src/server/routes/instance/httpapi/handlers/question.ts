import { Question } from "@/question"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { Database } from "@opencode-ai/core/database/database"
import { QuestionID } from "@/question/schema"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { QuestionNotFoundError } from "../errors"

export const questionHandlers = HttpApiBuilder.group(InstanceHttpApi, "question", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Question.Service
    const sessions = yield* Session.Service
    const isPg = (yield* Database.Service).storage === "postgres"

    const owns = (sessionID: string) =>
      isPg
        ? sessions.get(SessionID.make(sessionID)).pipe(
            Effect.as(true),
            Effect.catchTag("NotFoundError", () => Effect.succeed(false)),
          )
        : Effect.succeed(true)

    const visible = (requests: ReadonlyArray<Question.Request>) =>
      isPg
        ? Effect.forEach(requests, (request) => owns(request.sessionID), { concurrency: "unbounded" }).pipe(
            Effect.map((owned) => requests.filter((_, index) => owned[index])),
          )
        : Effect.succeed(requests)

    const list = Effect.fn("QuestionHttpApi.list")(function* () {
      return yield* visible(yield* svc.list())
    })

    const reply = Effect.fn("QuestionHttpApi.reply")(function* (ctx: {
      params: { requestID: QuestionID }
      payload: Question.Reply
    }) {
      const request = (yield* svc.list()).find((item) => item.id === ctx.params.requestID)
      if (!request || !(yield* owns(request.sessionID))) {
        return yield* new QuestionNotFoundError({
          requestID: String(ctx.params.requestID),
          message: `Question request not found: ${ctx.params.requestID}`,
        })
      }
      yield* svc
        .reply({
          requestID: ctx.params.requestID,
          answers: ctx.payload.answers,
        })
        .pipe(
          Effect.catchTag("Question.NotFoundError", (error) =>
            Effect.fail(
              new QuestionNotFoundError({
                requestID: String(error.requestID),
                message: `Question request not found: ${error.requestID}`,
              }),
            ),
          ),
        )
      return true
    })

    const reject = Effect.fn("QuestionHttpApi.reject")(function* (ctx: { params: { requestID: QuestionID } }) {
      const request = (yield* svc.list()).find((item) => item.id === ctx.params.requestID)
      if (!request || !(yield* owns(request.sessionID))) {
        return yield* new QuestionNotFoundError({
          requestID: String(ctx.params.requestID),
          message: `Question request not found: ${ctx.params.requestID}`,
        })
      }
      yield* svc.reject(ctx.params.requestID).pipe(
        Effect.catchTag("Question.NotFoundError", (error) =>
          Effect.fail(
            new QuestionNotFoundError({
              requestID: String(error.requestID),
              message: `Question request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    return handlers.handle("list", list).handle("reply", reply).handle("reject", reject)
  }),
)
