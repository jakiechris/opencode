import { EventV2 } from "@opencode-ai/core/event"
import { Effect, Option, Stream } from "effect"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as Sse from "effect/unstable/encoding/Sse"
import { Api } from "../api"

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

export const EventHandler = HttpApiBuilder.group(Api, "server.event", (handlers) =>
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    return handlers.handleRaw("event.subscribe", () =>
      Effect.gen(function* () {
        const tenant = Option.getOrUndefined(yield* Effect.serviceOption(PgTenant.TenantContext))
        const connected = {
          id: EventV2.ID.create(),
          type: "server.connected",
          data: {},
        }
        // The response body stream is consumed after the handler returns, so carry
        // the request tenant explicitly instead of relying on ambient context.
        const all = tenant
          ? events.all().pipe(Stream.provideService(PgTenant.TenantContext, tenant))
          : events.all()
        const visible = all.pipe(
          Stream.filter((event) => PgTenant.matches(tenant, event.tenant)),
        )
        return HttpServerResponse.stream(
          Stream.make(connected).pipe(
            Stream.concat(visible),
            Stream.map(eventData),
            Stream.pipeThroughChannel(Sse.encode()),
            Stream.encodeText,
          ),
          {
            contentType: "text/event-stream",
            headers: {
              "Cache-Control": "no-cache, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            },
          },
        )
      }),
    )
  }),
)
