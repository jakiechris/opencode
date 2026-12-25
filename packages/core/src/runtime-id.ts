import os from "node:os"
import { randomUUID } from "node:crypto"

const bootID = randomUUID()

export const INSTANCE_ID = `${process.env.OPENCODE_POD_NAME ?? os.hostname()}/${bootID}`

export function instanceID() {
  return INSTANCE_ID
}
