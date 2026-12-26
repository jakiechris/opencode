import { createMemo } from "solid-js"
import { useSync } from "../context/sync"
import { map, pipe, sortBy } from "remeda"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { DialogModel } from "./dialog-model"
import { useTheme } from "../context/theme"

export function providerOptions(list: { id: string; name: string }[]) {
  return pipe(
    list,
    sortBy(
      (x) => x.name.toLowerCase(),
      (x) => x.id,
    ),
    map((provider) => ({
      title: provider.name,
      value: provider.id,
      category: "Providers",
    })),
  )
}

export function createDialogProviderOptions() {
  const sync = useSync()
  const dialog = useDialog()

  const options = createMemo(() => {
    return pipe(
      providerOptions(sync.data.provider),
      map((provider) => ({
        ...provider,
        onSelect() {
          dialog.replace(() => <DialogModel providerID={provider.value} />)
        },
      })),
    )
  })
  return options
}

export function DialogProvider() {
  const options = createDialogProviderOptions()
  const { theme } = useTheme()
  return (
    <DialogSelect
      title="Select provider"
      options={options()}
      emptyView={<text fg={theme.textMuted}>No providers configured. Add a provider to opencode.json.</text>}
    />
  )
}
