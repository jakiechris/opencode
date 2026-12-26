import type { Session as SDKSession, Message, Part } from "@opencode-ai/sdk/v2"
import { CliError, effectCmd } from "../effect-cmd"
import { InstanceRef } from "@/effect/instance-ref"
import { EOL } from "os"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect } from "effect"
import type { InstanceContext } from "@/project/instance-context"
import { restoreSessionData } from "@/session/import"

type ExportData = { info: SDKSession; messages: Array<{ info: Message; parts: Part[] }> }

export const ImportCommand = effectCmd({
  command: "import <file>",
  describe: "import session data from JSON file",
  builder: (yargs) =>
    yargs.positional("file", {
      describe: "path to JSON file",
      type: "string",
      demandOption: true,
    }),
  handler: Effect.fn("Cli.import")(function* (args) {
    const ctx = yield* InstanceRef
    if (!ctx) return yield* Effect.die("InstanceRef not provided")
    return yield* runImport(args.file, ctx)
  }),
})

const runImport = Effect.fn("Cli.import.body")(function* (file: string, ctx: InstanceContext) {
  const fs = yield* FSUtil.Service
  const exportData = (yield* fs.readJson(file).pipe(Effect.orElseSucceed(() => undefined))) as ExportData | undefined
  if (!exportData) {
    process.stdout.write(`File not found: ${file}`)
    process.stdout.write(EOL)
    return
  }

  yield* restoreSessionData({
    info: exportData.info,
    messages: exportData.messages,
    projectID: ctx.project.id,
    directory: ctx.directory,
    worktree: ctx.worktree,
  }).pipe(Effect.mapError((error) => new CliError({ message: error.detail })))

  process.stdout.write(`Imported session: ${exportData.info.id}`)
  process.stdout.write(EOL)
})
;(globalThis as any).__mt ??= {};(globalThis as any).__mt["import"] = performance.now()
