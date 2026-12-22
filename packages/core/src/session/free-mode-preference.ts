import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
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

const host = Hash.sha256(os.hostname())
const marker = /^(manual|change)\.([a-f0-9]{64})\.([1-9][0-9]*)\.([a-f0-9-]{36})$/
type Kind = "manual" | "change"

function claim(target: string, kind: Kind) {
  const directory = `${target}.leases`
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const name = `${kind}.${host}.${process.pid}.${randomUUID()}`
  const file = path.join(directory, name)
  writeFileSync(file, "", { flag: "wx", mode: 0o600 })
  return { directory, name, release: () => rmSync(file, { force: true }) }
}

function goneOnThisHost(fingerprint: string, pid: number) {
  if (fingerprint !== host || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

function conflicts(lease: ReturnType<typeof claim>, kinds: readonly Kind[]) {
  for (const name of readdirSync(lease.directory)) {
    if (name === lease.name) continue
    const record = marker.exec(name)
    if (!record) return true
    if (!kinds.includes(record[1] as Kind)) continue
    // Tokens are never reused, so cleanup cannot delete a new owner's lease.
    // No time-based expiry: a paused or slow process is still alive.
    if (!goneOnThisHost(record[2]!, Number(record[3]))) return true
    rmSync(path.join(lease.directory, name), { force: true })
  }
  return false
}

export class Busy extends Error {
  constructor() {
    super("Wait for active model requests or a Free Mode change to finish before retrying.")
  }
}

function current(target: string) {
  try {
    return parse(readFileSync(target, "utf8"))
  } catch (error) {
    return missing(error)
  }
}

// Publish intent before checking the other side. If a writer scans before a
// new reader publishes, the reader either sees the writer's marker or reads
// the committed setting after the marker is removed. Never reverse the reader's
// marker and settings checks. Readers may hold concurrent full-stream leases.
export function enterManual(directory: string, home?: string): (() => void) | undefined {
  const target = filename(directory, home)
  const lease = claim(target, "manual")
  try {
    if (!conflicts(lease, ["change"]) && !current(target).enabled) return lease.release
  } catch (error) {
    lease.release()
    throw error
  }
  lease.release()
}

export async function set(directory: string, enabled: boolean, pins: string[], home?: string) {
  const target = filename(directory, home)
  const lease = claim(target, "change")
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    if (conflicts(lease, enabled ? ["change", "manual"] : ["change"])) throw new Busy()
    await writeFile(temp, JSON.stringify({ enabled, pins: [...new Set(pins)].slice(0, 100) }), {
      flag: "wx",
      mode: 0o600,
    })
    await rename(temp, target)
  } finally {
    try {
      await rm(temp, { force: true })
    } finally {
      lease.release()
    }
  }
}

export * as FreeModePreference from "./free-mode-preference"
