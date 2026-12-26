import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261226112417_remove_account_auth_share",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`DROP TABLE \`account_state\`;`)
      yield* tx.run(`DROP TABLE \`account\`;`)
      yield* tx.run(`DROP TABLE \`control_account\`;`)
      yield* tx.run(`DROP TABLE \`credential\`;`)
      yield* tx.run(`DROP TABLE \`session_share\`;`)
      yield* tx.run(`ALTER TABLE \`session\` DROP COLUMN \`share_url\`;`)
    })
  },
} satisfies DatabaseMigration.Migration
