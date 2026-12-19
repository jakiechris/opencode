import { Dialog, DialogFooter } from "@opencode-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { createSignal, Show } from "solid-js"
import { isValidTenant, isValidTenantField, type Tenant } from "@/utils/tenant"

export type TenantPromptOptions = {
  title?: string
  description?: string
  confirmLabel?: string
  error?: string
}

function DialogTenant(
  props: TenantPromptOptions & { onConfirm: (tenant: Tenant) => void; onCancel: () => void },
) {
  const dialog = useDialog()
  const [appID, setAppID] = createSignal("")
  const [userID, setUserID] = createSignal("")
  const [error, setError] = createSignal(props.error ?? "")

  const submit = (event: Event) => {
    event.preventDefault()
    const app_id = appID().trim()
    const user_id = userID().trim()
    if (!isValidTenantField(app_id) || !isValidTenantField(user_id)) {
      setError("app_id and user_id must match ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$")
      return
    }
    const tenant = { app_id, user_id }
    if (!isValidTenant(tenant)) return
    props.onConfirm(tenant)
    dialog.close()
  }

  const cancel = () => {
    props.onCancel()
    dialog.close()
  }

  return (
    <Dialog
      title={props.title ?? "Session tenant"}
      description={
        props.description ?? "Enter the trusted app_id and user_id for the new session. Both fields are required."
      }
    >
      <form onSubmit={submit} class="flex flex-col gap-3">
        <label class="flex flex-col gap-1 text-12-regular text-text-base">
          <span>app_id</span>
          <input
            autofocus
            name="app_id"
            autocomplete="off"
            class="px-2 py-1.5 rounded border border-border-base bg-surface-base text-text-strong"
            value={appID()}
            onInput={(event) => {
              setAppID(event.currentTarget.value)
              setError("")
            }}
          />
        </label>
        <label class="flex flex-col gap-1 text-12-regular text-text-base">
          <span>user_id</span>
          <input
            name="user_id"
            autocomplete="off"
            class="px-2 py-1.5 rounded border border-border-base bg-surface-base text-text-strong"
            value={userID()}
            onInput={(event) => {
              setUserID(event.currentTarget.value)
              setError("")
            }}
          />
        </label>
        <Show when={error()}>
          <div role="alert" class="text-12-regular text-text-critical-base">
            {error()}
          </div>
        </Show>
        <DialogFooter>
          <ButtonV2 type="button" variant="ghost" onClick={cancel}>
            Cancel
          </ButtonV2>
          <ButtonV2 type="submit">{props.confirmLabel ?? "Create session"}</ButtonV2>
        </DialogFooter>
      </form>
    </Dialog>
  )
}

export function requestTenant(
  dialog: ReturnType<typeof useDialog>,
  options?: TenantPromptOptions,
): Promise<Tenant | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (tenant: Tenant | undefined) => {
      if (settled) return
      settled = true
      resolve(tenant)
    }
    dialog.show(
      () => <DialogTenant {...options} onConfirm={finish} onCancel={() => finish(undefined)} />,
      () => finish(undefined),
    )
  })
}
