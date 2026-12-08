import { HttpServer } from "effect/unstable/http"

// Test servers bind 0.0.0.0, which is not a usable destination address. A proxy configured
// through HTTP_PROXY swallows such a request (no_proxy lists loopback, never 0.0.0.0) and
// answers 502, so always dial the server back over loopback.
export function serverAddress(address: HttpServer.Address) {
  return HttpServer.formatAddress(address).replace("//0.0.0.0:", "//127.0.0.1:")
}
