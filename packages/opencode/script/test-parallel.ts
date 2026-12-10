// Runs the package test suite as N parallel `bun test --shard=i/N` processes and
// merges the per-shard JUnit reports into the junit.xml the CI timing artifact
// expects. The suite is ~350 files serialized in one process (#872); sharding
// cuts CI wall time without dropping any test. Pass file filters to run
// single-process as before, e.g. `bun run test test/session/prompt.test.ts`.
// Override the shard count with TEST_SHARDS (default 3).
const shards = Math.max(1, Number(Bun.env.TEST_SHARDS ?? 3))
const args = process.argv.slice(2)
const base = ["bun", "test", "--timeout", "30000", "--only-failures", "--reporter=junit"]

if (args.length > 0 || shards === 1) {
  const proc = Bun.spawn([...base, "--reporter-outfile=junit.xml", ...args], {
    stdio: ["inherit", "inherit", "inherit"],
  })
  process.exit(await proc.exited)
}

const procs = Array.from({ length: shards }, (_, i) =>
  Bun.spawn([...base, `--shard=${i + 1}/${shards}`, `--reporter-outfile=junit.shard-${i + 1}.xml`], {
    stdio: ["inherit", "inherit", "inherit"],
  }),
)
const exits = await Promise.all(procs.map((proc) => proc.exited))

const reports = await Promise.all(
  exits.map(async (_, i) => {
    const file = Bun.file(`junit.shard-${i + 1}.xml`)
    if (await file.exists()) return file.text()
    console.error(`shard ${i + 1}: no junit.shard-${i + 1}.xml written`)
  }),
)

const parsed = reports.flatMap((text, i) => {
  if (!text) return []
  const match = text.match(/<testsuites([^>]*)>([\s\S]*)<\/testsuites>/)
  if (!match) {
    console.error(`shard ${i + 1}: junit.shard-${i + 1}.xml is not a bun junit report`)
    return []
  }
  const attrs = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
  return [{ attrs, body: match[2] }]
})

const sum = (key: string) => parsed.reduce((acc, report) => acc + Number(report.attrs[key] ?? 0), 0)
const time = parsed.reduce((acc, report) => acc + Number(report.attrs.time ?? 0), 0)
await Bun.write(
  "junit.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${sum("tests")}" assertions="${sum("assertions")}" failures="${sum("failures")}" skipped="${sum("skipped")}" time="${time}">${parsed.map((report) => report.body).join("")}\n</testsuites>\n`,
)

exits.forEach((code, i) => {
  if (code !== 0) console.error(`shard ${i + 1}: exited with code ${code}`)
})
if (parsed.length < shards) console.error("merged junit.xml is incomplete: some shards wrote no report")
process.exit(exits.every((code) => code === 0) && parsed.length === shards ? 0 : 1)
