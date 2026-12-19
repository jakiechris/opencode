import { DataProvider } from "@opencode-ai/session-ui/context"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { type Accessor, createEffect, createMemo, createResource, onCleanup, type ParentProps, Show, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { LocalProvider } from "@/context/local"
import { SDKProvider, useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { decode64 } from "@/utils/base64"
import { Schema } from "effect"
import type { ServerConnection } from "@/context/server"
import { sessionHref } from "@/utils/session-route"
import { useServerSync } from "@/context/server-sync"
import { ensureSessionTenant, TenantRequiredError } from "@/utils/session-tenant"
import { encodeTenantHeader } from "@/utils/tenant"
import { formatServerError } from "@/utils/server-errors"

export function DirectoryDataProvider(
  props: ParentProps<{
    directory: string | Accessor<string>
    draftID?: string
    server?: Accessor<ServerConnection.Key | undefined>
  }>,
) {
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const sync = useSync()
  const sdk = useSDK()
  const serverSync = useServerSync()
  const dialog = useDialog()
  const language = useLanguage()
  const [ui, setUi] = createStore({ retry: 0, tenantRequired: false })
  const directory = () => (typeof props.directory === "function" ? props.directory() : props.directory)
  const slug = createMemo(() => base64Encode(directory()))
  const href = (sessionID: string) => {
    const server = props.server?.()
    if (server) return sessionHref(server, sessionID)
    return `/${slug()}/session/${sessionID}`
  }

  createEffect(() => {
    // A draft lives at /new-session?draftId=… and has no directory segment to normalize.
    if (props.draftID || props.server?.()) return
    const next = sync().data.path.directory
    if (!next || next === directory()) return
    const path = location.pathname.slice(slug().length + 1)
    navigate(`/${base64Encode(next)}${path}${location.search}${location.hash}`, { replace: true })
  })

  const [sessionSync] = createResource(
    () => {
      const id = params.id
      if (!id) return
      const state = serverSync().tenant.state
      if (state === "unknown") return
      return { id, state, server: sdk().url, retry: ui.retry }
    },
    async (input) => {
      if (input.state === "required") {
        const access = await ensureSessionTenant({
          server: input.server,
          sessionID: input.id,
          state: input.state,
          dialog,
          cached: untrack(() => serverSync().session.peek(input.id)),
          load: async (tenant) => {
            const response = await sdk().createClient({
              directory: sdk().directory,
              throwOnError: true,
              headers: { "x-message-meta": encodeTenantHeader(tenant) },
            }).session.get({ sessionID: input.id })
            if (!response.data) throw new Error(`Session not found: ${input.id}`)
            return response.data
          },
        })
        if (!access) throw new TenantRequiredError()
        sync().session.remember(access.session)
      }
      await sync().session.sync(input.id)
    },
  )

  createEffect(() => {
    if (sessionSync.state !== "errored") {
      if (sessionSync.state === "ready") setUi("tenantRequired", false)
      return
    }
    const error = sessionSync.error
    if (error instanceof TenantRequiredError) {
      setUi("tenantRequired", true)
      showToast({
        variant: "error",
        title: "Tenant required",
        description: "Enter app_id and user_id again, or select another session.",
      })
      return
    }
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: formatServerError(error, language.t),
    })
  })

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return
    serverSync().session.pin(sessionID)
    onCleanup(() => serverSync().session.unpin(sessionID))
  })

  return (
    <Show when={directory()} keyed>
      {(directory) => (
        <Show
          when={!ui.tenantRequired}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <div class="text-14-medium">Tenant required</div>
              <div class="text-13-regular text-text-weak">
                Enter app_id and user_id again, or select another session.
              </div>
              <div class="flex gap-2">
                <Button
                  onClick={() => {
                    setUi("tenantRequired", false)
                    setUi("retry", (value) => value + 1)
                  }}
                >
                  Enter tenant
                </Button>
                <Button variant="ghost" onClick={() => navigate("/")}>
                  Back
                </Button>
              </div>
            </div>
          }
        >
          <DataProvider
            data={sync().data}
            directory={directory}
            onNavigateToSession={(sessionID: string) => navigate(href(sessionID))}
            onSessionHref={href}
          >
            <LocalProvider>{props.children}</LocalProvider>
          </DataProvider>
        </Show>
      )}
    </Show>
  )
}

export const ProjectDirString = Schema.String.pipe(Schema.brand("ProjectDirString"))
export type ProjectDirString = Schema.Schema.Type<typeof ProjectDirString>

export function decodeDirectory(dir: string): ProjectDirString | undefined {
  const decoded = decode64(dir)
  if (!decoded) return
  return ProjectDirString.make(decoded)
}

export default function Layout(props: ParentProps) {
  const params = useParams()
  const language = useLanguage()
  const navigate = useNavigate()
  let invalid = ""

  const resolved = createMemo(() => {
    if (!params.dir) return ""
    return decodeDirectory(params.dir) ?? ""
  })

  createEffect(() => {
    const dir = params.dir
    if (!dir) return
    if (resolved()) {
      invalid = ""
      return
    }
    if (invalid === dir) return
    invalid = dir
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: language.t("directory.error.invalidUrl"),
    })
    navigate("/", { replace: true })
  })

  return (
    <Show when={resolved()} keyed>
      {(resolved) => (
        <SDKProvider directory={resolved}>
          <DirectoryDataProvider directory={resolved}>{props.children}</DirectoryDataProvider>
        </SDKProvider>
      )}
    </Show>
  )
}
