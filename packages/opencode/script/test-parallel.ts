// Runs the package test suite as N parallel `bun test --shard=i/N` processes and
// merges the per-shard JUnit reports into the junit.xml the CI timing artifact
// expects. The suite is ~350 files serialized in one process (#872); sharding
// cuts CI wall time without dropping any test. Pass file filters to run
// single-process as before, e.g. `bun run test test/session/prompt.test.ts`.
// Override the shard count with TEST_SHARDS (accepted range 1-16). Default 3, but
// 2 on Windows: runners there spawn CLI children much more slowly, and tests with
// internal 60s interaction bounds (e.g. cli/run/child-permission, cli/run/
// fixture-session-isolation) time out under 3-way parallelism while passing serially.
const fallback = process.platform === "win32" ? 2 : 3
const requested = Number(Bun.env.TEST_SHARDS ?? fallback)
const shards = Number.isInteger(requested) && requested >= 1 && requested <= 16 ? requested : fallback
if (shards !== requested) console.warn(`TEST_SHARDS=${Bun.env.TEST_SHARDS} is not an integer in 1-16; using ${fallback}`)
const args = process.argv.slice(2)
const base = ["bun", "test", "--timeout", "30000", "--only-failures", "--reporter=junit"]

if (args.length > 0 || shards === 1) {
  const proc = Bun.spawn([...base, "--reporter-outfile=junit.xml", ...args], {
    stdio: ["inherit", "inherit", "inherit"],
  })
  process.exit(await proc.exited)
}

// Drop stale reports first: a shard that crashes before writing must not have
// an old junit.shard-N.xml merged as if it were from this run.
for await (const stale of new Bun.Glob("junit*.xml").scan({ onlyFiles: true })) await Bun.file(stale).delete()


// Probe branch only: sample each shard's RSS so junit per-file timings can be
// mapped against memory growth. Main process pid only (the panicking process).
const rssSample = async (pid: number): Promise<number> => {
  if (process.platform === "win32") {
    try {
      const out = Bun.spawnSync(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]).stdout.toString()
      const m = out.match(/"([\d,\.]+)\s*K"\s*$/)
      return m ? Number(m[1].replace(/[.,]/g, "")) / 1024 : 0
    } catch { return 0 }
  }
  const status = await Bun.file(`/proc/${pid}/status`).text().catch(() => "")
  const m = status.match(/^VmRSS:\s+(\d+) kB/m)
  return m ? Number(m[1]) / 1024 : 0
}

const pump = async (stream: ReadableStream<Uint8Array>, prefix: string, out: { write: (chunk: string) => unknown }) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let rest = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n")
    rest = lines.pop() ?? ""
    for (const line of lines) out.write(`${prefix}${line}\n`)
  }
  if (rest) out.write(`${prefix}${rest}\n`)
}

// Prefix each shard's streamed output so failures stay attributable when shards
// interleave on the shared CI log. Streaming stays live: buffering until exit
// would lose everything if the step hits its timeout.
const running = Array.from({ length: shards }, async (_, i) => {
  const prefix = `[shard ${i + 1}] `
  const proc = Bun.spawn([...base, `--shard=${i + 1}/${shards}`, `--reporter-outfile=junit.shard-${i + 1}.xml`], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  const t0 = performance.now()
  const sampler = setInterval(() => {
    void rssSample(proc.pid).then((rss) => {
      if (rss > 0) console.log(`[RSSPROBE] shard=${i + 1} t=${((performance.now() - t0) / 1000).toFixed(1)} rssMB=${rss.toFixed(0)}`)
    })
  }, process.platform === "win32" ? 1000 : 500)
  const [, , exit] = await Promise.all([
    pump(proc.stdout, prefix, process.stdout),
    pump(proc.stderr, prefix, process.stderr),
    proc.exited,
  ])
  clearInterval(sampler)
  const finalRss = await rssSample(proc.pid)
  console.log(`[RSSPROBE] shard=${i + 1} final t=${((performance.now() - t0) / 1000).toFixed(1)} rssMB=${finalRss.toFixed(0)} exit=${exit}`)
  return exit
})
const exits = await Promise.all(running)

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
