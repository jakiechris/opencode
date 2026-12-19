import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { Database } from "@opencode-ai/core/database/database"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { PermissionNotFoundError } from "../errors"

export const permissionHandlers = HttpApiBuilder.group(InstanceHttpApi, "permission", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Permission.Service
    const sessions = yield* Session.Service
    const isPg = (yield* Database.Service).storage === "postgres"

    const owns = (sessionID: string) =>
      isPg
        ? sessions.get(SessionID.make(sessionID)).pipe(
            Effect.as(true),
            Effect.catchTag("NotFoundError", () => Effect.succeed(false)),
          )
        : Effect.succeed(true)

    const visible = (requests: ReadonlyArray<PermissionV1.Request>) =>
      isPg
        ? Effect.forEach(requests, (request) => owns(request.sessionID), { concurrency: "unbounded" }).pipe(
            Effect.map((owned) => requests.filter((_, index) => owned[index])),
          )
        : Effect.succeed(requests)

    const list = Effect.fn("PermissionHttpApi.list")(function* () {
      return yield* visible(yield* svc.list())
    })

    const reply = Effect.fn("PermissionHttpApi.reply")(function* (ctx: {
      params: { requestID: PermissionV1.ID }
      payload: PermissionV1.ReplyBody
    }) {
      const request = (yield* svc.list()).find((item) => item.id === ctx.params.requestID)
      if (!request || !(yield* owns(request.sessionID))) {
        return yield* new PermissionNotFoundError({
          requestID: String(ctx.params.requestID),
          message: `Permission request not found: ${ctx.params.requestID}`,
        })
      }
      yield* svc
        .reply({
          requestID: ctx.params.requestID,
          reply: ctx.payload.reply,
          message: ctx.payload.message,
        })
        .pipe(
          Effect.catchTag("Permission.NotFoundError", (error) =>
            Effect.fail(
              new PermissionNotFoundError({
                requestID: String(error.requestID),
                message: `Permission request not found: ${error.requestID}`,
              }),
            ),
          ),
        )
      return true
    })

    return handlers.handle("list", list).handle("reply", reply)
  }),
)
