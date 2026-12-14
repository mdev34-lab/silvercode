// Split only the Linux CI application suite. Preserve the ordinary invocation
// (including its filters, reporter and timeout) everywhere else.
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { enabled, heartbeat } from "../test/lib/ci-timeout-probe"

const shards = 3
const maxConcurrentShards = 2 // Temporary load comparison: keep the same three partitions.
const args = process.argv.slice(2)
const base = ["bun", "test", "--timeout", "30000", "--only-failures", "--reporter=junit"]

// Keep heartbeats outside the observed processes, including focused local runs.
function observe<T>(pid: number, prefix: string, wait: () => Promise<T>, sidecar?: string): Promise<T> {
  if (!enabled || process.platform !== "linux") return wait()
  const snapshot = heartbeat(pid)
  let drained = 0
  const drain = () => {
    if (!sidecar) return
    try {
      const lines = readFileSync(sidecar, "utf8").split("\n").slice(0, -1)
      for (const line of lines.slice(drained)) process.stderr.write(`${prefix}${line}\n`)
      drained = lines.length
    } catch {}
  }
  const sample = () => {
    drain()
    process.stderr.write(snapshot().map((line) => prefix + line + "\n").join(""))
  }
  sample()
  const timer = setInterval(sample, 5000)
  return wait().finally(() => {
    clearInterval(timer)
    drain()
  })
}

if (process.platform !== "linux" || Bun.env.CI !== "true" || args.length > 0) {
  const probeDir = enabled && process.platform === "linux" ? await mkdtemp(path.join(tmpdir(), "silvercode-acp-probe-")) : undefined
  const sidecar = probeDir ? path.join(probeDir, "child-phases.log") : undefined
  let status: number
  try {
    const proc = Bun.spawn([...base, "--reporter-outfile=junit.xml", ...args], {
      stdio: ["inherit", "inherit", "inherit"],
      ...(sidecar ? { env: { ...process.env, SILVERCODE_ACP_PROBE_FILE: sidecar } } : {}),
    })
    status = await observe(proc.pid, "", () => proc.exited, sidecar)
  } finally {
    if (probeDir) await rm(probeDir, { recursive: true, force: true })
  }
  process.exit(status)
}

// Never publish a previous run's artifact. Isolate shard output in a new temp
// directory and publish the merged report only after every shard wrote XML.
await rm("junit.xml", { force: true })
const directory = await mkdtemp(path.join(tmpdir(), "silvercode-junit-"))
const reportPath = (index: number) => path.join(directory, `shard-${index + 1}.xml`)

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

let exitCode = 1
try {
  // Prefix each shard's streamed output so failures stay attributable when shards
  // interleave on the shared CI log. Streaming stays live: buffering until exit
  // would lose everything if the step hits its timeout.
  const runShard = async (i: number) => {
    const prefix = `[shard ${i + 1}] `
    const sidecar = enabled ? path.join(directory, `acp-child-phases-${i + 1}.log`) : undefined
    const proc = Bun.spawn([...base, `--shard=${i + 1}/${shards}`, `--reporter-outfile=${reportPath(i)}`], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(sidecar ? { env: { ...process.env, SILVERCODE_ACP_PROBE_FILE: sidecar } } : {}),
    })
    return observe(proc.pid, prefix, async () => {
      const [, , exit] = await Promise.all([
        pump(proc.stdout, prefix, process.stdout),
        pump(proc.stderr, prefix, process.stderr),
        proc.exited,
      ])
      return exit
    }, sidecar)
  }
  const exits: number[] = []
  // Let either lane take the next shard. A nonzero test exit does not skip it.
  let nextShard = 0
  await Promise.all(
    Array.from({ length: maxConcurrentShards }, async () => {
      while (nextShard < shards) {
        const i = nextShard++
        exits[i] = await runShard(i)
      }
    }),
  )

  const reports = await Promise.all(
    exits.map(async (_, i) => {
      const file = Bun.file(reportPath(i))
      if (await file.exists()) return file.text()
      console.error(`shard ${i + 1}: no junit.shard-${i + 1}.xml written`)
    }),
  )

  const parsed = reports.flatMap((text, i) => {
    if (!text) return []
    const match = text.match(/^\s*(?:<\?xml[^>]*\?>\s*)?<testsuites([^>]*)>([\s\S]*)<\/testsuites>\s*$/)
    if (!match) {
      console.error(`shard ${i + 1}: junit.shard-${i + 1}.xml is not a bun junit report`)
      return []
    }
    const attrs = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
    if (!["tests", "assertions", "failures", "skipped", "time"].every((key) => Number.isFinite(Number(attrs[key])))) {
      console.error(`shard ${i + 1}: incomplete JUnit counts`)
      return []
    }
    return [{ attrs, body: match[2] }]
  })

  const sum = (key: string) => parsed.reduce((acc, report) => acc + Number(report.attrs[key] ?? 0), 0)
  const time = parsed.reduce((acc, report) => acc + Number(report.attrs.time ?? 0), 0)
  if (parsed.length === shards)
    await Bun.write(
      "junit.xml",
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${sum("tests")}" assertions="${sum("assertions")}" failures="${sum("failures")}" skipped="${sum("skipped")}" time="${time}">${parsed.map((report) => report.body).join("")}\n</testsuites>\n`,
    )

  exits.forEach((code, i) => {
    if (code !== 0) console.error(`shard ${i + 1}: exited with code ${code}`)
  })
  if (parsed.length < shards) console.error("merged junit.xml is incomplete: some shards wrote no report")
  exitCode = exits.every((code) => code === 0) && parsed.length === shards && sum("failures") === 0 ? 0 : 1
} finally {
  await rm(directory, { recursive: true, force: true })
}
process.exit(exitCode)
