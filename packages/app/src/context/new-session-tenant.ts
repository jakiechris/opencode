import { useDialog } from "@opencode-ai/ui/context/dialog"
import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js"
import { requestTenant } from "@/components/dialog-tenant"
import { useSDK } from "./sdk"
import { useServerSync } from "./server-sync"
import { clearActiveTenant, setActiveTenant, type Tenant } from "@/utils/tenant"

export function useNewSessionTenant(enabled: Accessor<boolean> = () => true) {
  const dialog = useDialog()
  const sdk = useSDK()
  const serverSync = useServerSync()
  const [tenant, setTenant] = createSignal<Tenant>()
  let promptedFor: string | undefined
  let pending: Promise<Tenant | undefined> | undefined
  let disposed = false

  onCleanup(() => {
    disposed = true
  })

  const prompt = () => {
    if (pending) return pending
    const url = sdk().url
    clearActiveTenant(url)
    setTenant(undefined)
    pending = requestTenant(dialog, {
      title: "New session tenant",
      description: "Enter the trusted app_id and user_id for the new session. Both fields are required.",
      confirmLabel: "Use tenant",
    })
      .then((value) => {
        if (disposed) return undefined
        if (!value) return undefined
        setTenant(value)
        setActiveTenant(url, value)
        return value
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }

  createEffect(() => {
    if (!enabled()) {
      promptedFor = undefined
      return
    }
    const url = sdk().url
    const state = serverSync().tenant.state
    if (state === "off") {
      promptedFor = undefined
      return
    }
    if (state !== "required" || promptedFor === url) return
    promptedFor = url
    void prompt()
  })

  return { tenant, prompt }
}
