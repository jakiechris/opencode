export * as DurableEventManifest from "./durable-event-manifest"

import { Event } from "./event"
import { PermissionV1 } from "./permission-v1"
import { QuestionV1 } from "./question-v1"
import { SessionEvent } from "./session-event"
import { SessionV1 } from "./session-v1"

export const Durable = Event.durable([
  ...SessionV1.Event.Definitions.filter((definition) => definition.durable !== undefined),
  ...SessionEvent.DurableDefinitions,
  ...PermissionV1.Event.Definitions,
  ...QuestionV1.Event.Definitions,
])
