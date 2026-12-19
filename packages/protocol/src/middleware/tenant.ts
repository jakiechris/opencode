import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { InvalidRequestError, ForbiddenError, SessionNotFoundError } from "../errors"

export class TenantMiddleware extends HttpApiMiddleware.Service<TenantMiddleware>()(
  "@opencode/ProtocolHttpApiTenant",
  { error: [InvalidRequestError, ForbiddenError, SessionNotFoundError] },
) {}
