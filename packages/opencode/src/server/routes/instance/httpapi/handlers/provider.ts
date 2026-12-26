import { Provider } from "@/provider/provider"

import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"

export const providerHandlers = HttpApiBuilder.group(InstanceHttpApi, "provider", (handlers) =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service

    const list = Effect.fn("ProviderHttpApi.list")(function* () {
      const connected = yield* provider.list()
      return {
        all: Object.values(connected).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(connected),
        connected: Object.keys(connected),
      }
    })

    return handlers.handle("list", list)
  }),
)
