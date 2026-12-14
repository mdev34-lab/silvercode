// Temporary #905 diagnostic. Remove after capturing the stalled phase.
import { readFileSync, readdirSync } from "node:fs"
import { Effect, Tracer } from "effect"

const requested = process.env.SILVERCODE_CI_TIMEOUT_PROBE
export const enabled =
  requested === "1" || (requested !== "0" && process.platform === "linux" && process.env.CI === "true")

export function stamp() {
  if (process.platform === "linux") {
    try {
      // Kernel boot clock, common to the shard, its subprocesses and the parent.
      return `boot_s=${readFileSync("/proc/uptime", "utf8").split(" ", 1)[0]}`
    } catch {}
  }
  return `process_ms=${performance.now().toFixed(1)}`
}

export function mark(label: string, phase: string) {
  if (enabled) process.stderr.write(`[ci-timeout-probe] ${stamp()} pid=${process.pid} ${label} ${phase}\n`)
}

export function phase<A, E, R>(label: string, name: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  if (!enabled) return effect
  return Effect.suspend(() => {
    mark(label, `${name}:start`)
    return effect.pipe(Effect.onExit((exit) => Effect.sync(() => mark(label, `${name}:end:${exit._tag}`))))
  })
}

export function phases(label: string, names: readonly string[]) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    if (!enabled) return effect
    return Effect.gen(function* () {
      const original = yield* Effect.tracer
      const tracer = Tracer.make({
        ...original,
        span(options) {
          const span = original.span(options)
          if (names.includes(options.name)) {
            mark(label, `${options.name}:start`)
            const end = span.end.bind(span)
            span.end = (time, exit) => {
              mark(label, `${options.name}:end:${exit._tag}`)
              end(time, exit)
            }
          }
          return span
        },
      })
      return yield* effect.pipe(Effect.withTracer(tracer))
    })
  }
}

// Linux-only, called outside the observed worker. No argv, thread names or payloads.
type ProcStat = { state: string; start: string; cpu: number; minflt: number; majflt: number }
function stats(path: string): ProcStat {
  const text = readFileSync(`${path}/stat`, "utf8")
  const fields = text
    .slice(text.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/)
  return {
    state: fields[0],
    start: fields[19],
    cpu: Number(fields[11]) + Number(fields[12]),
    minflt: Number(fields[7]),
    majflt: Number(fields[9]),
  }
}

function pressure(resource: "cpu" | "memory") {
  try {
    const text = readFileSync(`/proc/pressure/${resource}`, "utf8")
    const total = (kind: string) => text.match(new RegExp(`^${kind} [^\\n]*total=(\\d+)`, "m"))?.[1] ?? "na"
    return `${resource}_psi_some_us=${total("some")} ${resource}_psi_full_us=${total("full")}`
  } catch {
    return `${resource}_psi=unavailable`
  }
}

export function heartbeat(worker: number) {
  let previous = new Map<string, ProcStat>()
  return () => {
    const next = new Map<string, ProcStat>()
    const at = stamp()
    const sample = (path: string, key: string) => {
      try {
        const stat = stats(path)
        const prior = previous.get(key)
        const before = prior?.start === stat.start ? prior : undefined
        next.set(key, stat)
        return {
          ...stat,
          dcpu: before ? stat.cpu - before.cpu : undefined,
          dmin: before ? stat.minflt - before.minflt : undefined,
          dmaj: before ? stat.majflt - before.majflt : undefined,
        }
      } catch {
        return undefined // A child or thread can exit between listing and reading.
      }
    }
    const value = (n: number | undefined) => n ?? "na"
    const job = (pid: number, role: string) => {
      const root = `/proc/${pid}`
      const proc = sample(root, `${pid}`)
      const head = `[ci-timeout-probe] ${at} pid=${pid} worker=${worker} role=${role}`
      if (!proc) return `${head} sample=unavailable`
      let rss = "na"
      let tids: string[] = []
      try {
        rss = readFileSync(`${root}/status`, "utf8").match(/^VmRSS:\s+(\d+) kB/m)?.[1] ?? "na"
        tids = readdirSync(`${root}/task`)
      } catch {}
      const threads = tids.flatMap((tid) => {
        const stat = sample(`${root}/task/${tid}`, `${pid}/${tid}`)
        return stat ? [{ tid, ...stat }] : []
      })
      const main = threads.find((thread) => thread.tid === String(pid))
      const hot = threads
        .filter((thread) => thread !== main)
        .sort((a, b) => (b.dcpu ?? -1) - (a.dcpu ?? -1))
        .slice(0, 3)
      const describe = (t: NonNullable<typeof main>) =>
        [t.tid, t.state, value(t.dcpu), value(t.dmin), value(t.dmaj)].join(":")
      return `${head} state=${proc.state} cpu_ticks=${proc.cpu} d_cpu_ticks=${value(proc.dcpu)} d_minflt=${value(proc.dmin)} d_majflt=${value(proc.dmaj)} rss_kib=${rss} threads=${threads.length} main_tid_state_cpu_min_maj=${main ? describe(main) : "na"} hot_threads_tid_state_cpu_min_maj=${hot.map(describe).join(",") || "na"}`
    }
    let children: number[] = []
    try {
      children = readFileSync(`/proc/${worker}/task/${worker}/children`, "utf8")
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((pid) => pid > 0)
    } catch {}
    const lines = [
      `${job(worker, "worker")} direct_children=${children.length} ${pressure("cpu")} ${pressure("memory")}`,
      ...children.slice(0, 8).map((pid) => job(pid, "child")),
    ]
    previous = next
    return lines
  }
}
