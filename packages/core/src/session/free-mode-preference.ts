import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Global } from "../global"
import { Hash } from "../util/hash"

function filename(directory: string, home = Global.Path.state) {
  const resolved = path.resolve(directory)
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved
  return path.join(home, "free-mode", `${Hash.sha256(key)}.json`)
}

export async function get(directory: string, home?: string) {
  try {
    return parse(await readFile(filename(directory, home), "utf8"))
  } catch (error) {
    return missing(error)
  }
}

function missing(error: unknown) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return { enabled: false, pins: [] }
  throw error
}

function parse(data: string) {
  const value = JSON.parse(data) as unknown
  if (
    !value ||
    typeof value !== "object" ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean" ||
    !("pins" in value) ||
    !Array.isArray(value.pins) ||
    value.pins.some((pin) => typeof pin !== "string")
  ) {
    throw new Error("Free Mode setting is unreadable; cannot rule out paid inference")
  }
  return { enabled: value.enabled, pins: value.pins as string[] }
}

const manual = new Map<string, number>()
const changing = new Set<string>()

export class Busy extends Error {
  constructor() {
    super("Wait for active model requests to finish before enabling Free Mode.")
  }
}

// A manual generation can dispatch more than once (native retries, SDK tool
// follow-ups). Keep the lease until its stream closes, not just until headers.
export function enterManual(directory: string, home?: string): (() => void) | undefined {
  const target = filename(directory, home)
  if (changing.has(target)) return
  manual.set(target, (manual.get(target) ?? 0) + 1)
  let released = false
  const release = () => {
    if (released) return
    released = true
    const count = manual.get(target) ?? 0
    if (count <= 1) manual.delete(target)
    else manual.set(target, count - 1)
  }
  try {
    // This tiny inherited setting is read at stream entry. Avoid adding an
    // asynchronous scheduling boundary before an already-admitted v2 turn.
    const state = (() => {
      try {
        return parse(readFileSync(target, "utf8"))
      } catch (error) {
        return missing(error)
      }
    })()
    if (!state.enabled) return release
    release()
  } catch (error) {
    release()
    throw error
  }
}

export async function set(directory: string, enabled: boolean, pins: string[], home?: string) {
  const target = filename(directory, home)
  if (changing.has(target) || (enabled && manual.has(target))) throw new Busy()
  changing.add(target)
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(temp, JSON.stringify({ enabled, pins: [...new Set(pins)].slice(0, 100) }), { mode: 0o600 })
    await rename(temp, target)
  } finally {
    try {
      await rm(temp, { force: true })
    } finally {
      changing.delete(target)
    }
  }
}

export * as FreeModePreference from "./free-mode-preference"
