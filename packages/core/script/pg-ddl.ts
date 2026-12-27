import { PgDdl } from "../src/database/pg-ddl"

const args = process.argv.slice(2)
const option = (name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

const role = option("role") ?? PgDdl.DEFAULT_ROLE
const out = option("out") ?? "../../session-tools/opencode-pg-b2-ddl.sql"
const dmlOut = option("dml-out")
const start = option("start")
const [startYear, startMonth] = start ? start.split("-").map(Number) : [PgDdl.START_YEAR, PgDdl.START_MONTH]

if (!startYear || !startMonth || startMonth < 1 || startMonth > 12) {
  throw new Error("--start must be YYYY-MM")
}

const sql = PgDdl.generate({
  role,
  startYear,
  startMonth,
  completedAt: Math.floor(Date.now() / 1000) * 1000,
})

await Bun.write(out, sql)
if (dmlOut) {
  await Bun.write(
    dmlOut,
    PgDdl.generateDml({
      role,
      startYear,
      startMonth,
      completedAt: Math.floor(Date.now() / 1000) * 1000,
    }),
  )
}
console.log(`wrote ${out}${dmlOut ? ` and ${dmlOut}` : ""} (${PgDdl.TABLES.length} tables, ${PgDdl.partitions({ startYear, startMonth }).length} partitions)`)
