// Temporary #905 diagnostic. Remove after capturing the stalled phase.
import { readFileSync } from "node:fs"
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

// Called by the runner, outside the observed Bun test worker. CPU fields are
// cumulative user/system kernel ticks; RSS is KiB. No sensitive argv or paths.
export function heartbeat(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/)
    const rss = readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+) kB/m)?.[1] ?? "unavailable"
    return `[ci-timeout-probe] ${stamp()} pid=${pid} state=${fields[0]} cpu_user_ticks=${fields[11]} cpu_system_ticks=${fields[12]} rss_kib=${rss}`
  } catch {
    return `[ci-timeout-probe] ${stamp()} pid=${pid} sample=unavailable`
  }
}
