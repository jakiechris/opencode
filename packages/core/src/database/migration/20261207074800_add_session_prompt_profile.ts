import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261207074800_add_session_prompt_profile",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session\` ADD \`prompt_profile\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
