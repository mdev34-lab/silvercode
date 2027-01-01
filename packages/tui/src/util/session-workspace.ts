import os from "node:os"
import path from "node:path"
import { Locale } from "./locale"

/**
 * Two directories name the same workspace. Windows paths are case-insensitive
 * and arrive with either separator, so they compare after resolution and case
 * folding; everywhere else stays case-sensitive.
 */
export function samePath(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false
  const normalize = (value: string) => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, "")
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(a) === normalize(b)
}

/**
 * The right-aligned workspace label for a session row: "Home" for the user's
 * own folder, "Home<sep>projects<sep>silvercode" inside it, and the absolute
 * path for anything outside. Never "~". Long paths keep their tail, because the
 * end of a path identifies the workspace and the beginning does not.
 */
export function workspaceLabel(directory: string | undefined, options?: { home?: string; max?: number }) {
  if (!directory) return ""
  const home = path.resolve(options?.home ?? os.homedir())
  const target = path.resolve(directory)
  const label = (() => {
    if (samePath(target, home)) return "Home"
    const relative = path.relative(home, target)
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative))
      return ["Home", ...relative.split(path.sep)].join(path.sep)
    return target
  })()
  return Locale.truncateLeft(label, options?.max ?? 24)
}

/**
 * Sessions from the user's own folder sort ahead of every other workspace while
 * each side keeps its incoming (recency) order.
 */
export function homeFirst<T extends { directory: string }>(sessions: readonly T[], home?: string) {
  const root = home ?? os.homedir()
  return [
    ...sessions.filter((session) => samePath(session.directory, root)),
    ...sessions.filter((session) => !samePath(session.directory, root)),
  ]
}
