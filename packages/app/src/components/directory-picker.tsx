import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ServerConnection } from "@/context/server"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useCheckServerHealth } from "@/utils/server-health"
import { activeTenant, setActiveTenant, tenantState } from "@/utils/tenant"
import { lazy } from "solid-js"
import { DialogSelectDirectory } from "./dialog-select-directory"
import { directoryPickerKind } from "./directory-picker-policy"
import { requestTenant } from "./dialog-tenant"

const DialogSelectDirectoryV2 = lazy(() =>
  import("./dialog-select-directory-v2").then((module) => ({ default: module.DialogSelectDirectoryV2 })),
)

type DirectoryPickerInput = {
  server: ServerConnection.Any
  title?: string
  multiple?: boolean
  onSelect: (result: string | string[] | null) => void
}

export function useDirectoryPicker() {
  const platform = usePlatform()
  const settings = useSettings()
  const dialog = useDialog()
  const checkHealth = useCheckServerHealth()

  return (input: DirectoryPickerInput) => {
    if (directoryPickerKind(platform.platform, input.server) === "native" && platform.platform === "desktop") {
      void platform.openDirectoryPickerDialog({ title: input.title, multiple: input.multiple }).then(input.onSelect)
      return
    }

    const open = () => {
      let selected = false
      const onSelect = (result: string | string[] | null) => {
        selected = result !== null
        input.onSelect(result)
      }
      const cancel = () => {
        if (!selected) input.onSelect(null)
      }
      if (platform.platform === "desktop" && settings.general.newLayoutDesigns()) {
        dialog.show(() => <DialogSelectDirectoryV2 {...input} onSelect={onSelect} />, cancel)
        return
      }
      dialog.show(() => <DialogSelectDirectory {...input} onSelect={onSelect} />, cancel)
    }

    const url = input.server.http.url
    const state = tenantState(url)
    if (state === "off" || (state === "required" && activeTenant(url))) {
      open()
      return
    }

    void (async () => {
      if (tenantState(url) === "unknown") await checkHealth(input.server.http)
      if (tenantState(url) !== "required" || activeTenant(url)) {
        open()
        return
      }
      const tenant = await requestTenant(dialog, {
        title: "Project tenant",
        description: "Enter the trusted app_id and user_id to browse folders and open a project. Both fields are required.",
        confirmLabel: "Use tenant",
      })
      if (!tenant) {
        input.onSelect(null)
        return
      }
      setActiveTenant(url, tenant)
      open()
    })()
  }
}
