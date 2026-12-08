const { Arborist } = await import("@npmcli/arborist")
const a = new Arborist({ path: process.argv[2], binLinks: true, progress: false, ignoreScripts: true })
const t0 = Date.now()
const tick = setInterval(() => console.log("...running", Date.now() - t0, "ms"), 10000)
try {
  await a.reify({ add: ["@opencode-ai/plugin"], save: true, saveType: "prod" })
  console.log("RESULT OK", Date.now() - t0, "ms")
} catch (e: any) {
  console.log("RESULT FAIL", Date.now() - t0, "ms:", e.code, String(e.message).split("\n")[0].slice(0, 140))
}
clearInterval(tick)
process.exit(0)
