import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { FreeModePreference } from "@opencode-ai/core/session/free-mode-preference"

const policyURL = pathToFileURL(path.join(import.meta.dir, "../src/session/free-mode-preference.ts")).href
const worker = `
  const { FreeModePreference } = await import(Bun.argv[1]);
  const release = FreeModePreference.enterManual(Bun.argv[2], Bun.argv[3]);
  console.log(release ? "held" : "blocked");
  if (release) {
    await new Response(Bun.stdin.stream()).text();
    release();
  }
`

async function withDirectories(run: (directory: string, home: string, root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "silvercode-free-mode-"))
  const directory = path.join(root, "project")
  const home = path.join(root, "state")
  try {
    await mkdir(directory)
    return await run(directory, home, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function manualProcess(directory: string, home: string) {
  const child = Bun.spawn([process.execPath, "-e", worker, policyURL, directory, home], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  let status = ""
  try {
    while (!status.includes("\n")) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error("Manual worker exited before acquiring its lease")
      status += new TextDecoder().decode(chunk.value)
    }
    return { process: child, status: status.trim() }
  } catch (error) {
    child.kill()
    await child.exited
    throw error
  } finally {
    reader.releaseLock()
  }
}

test("separate processes share manual leases and observe committed settings", () =>
  withDirectories(async (directory, home, root) => {
    const first = await manualProcess(directory, home)
    try {
      expect(first.status).toBe("held")
      const second = await manualProcess(directory, home)
      try {
        expect(second.status).toBe("held")
        await expect(FreeModePreference.set(directory, true, [], home)).rejects.toBeInstanceOf(FreeModePreference.Busy)
        await FreeModePreference.set(root, true, [], home)
        expect(await FreeModePreference.get(root, home)).toEqual({ enabled: true, pins: [] })
      } finally {
        second.process.stdin.end()
        await second.process.exited
      }
      await expect(FreeModePreference.set(directory, true, [], home)).rejects.toBeInstanceOf(FreeModePreference.Busy)
    } finally {
      first.process.stdin.end()
      expect(await first.process.exited).toBe(0)
    }
    await FreeModePreference.set(directory, true, ["free"], home)
    const blocked = await manualProcess(directory, home)
    expect(blocked.status).toBe("blocked")
    expect(await blocked.process.exited).toBe(0)
    await FreeModePreference.set(directory, false, [], home)
    const release = FreeModePreference.enterManual(directory, home)
    expect(release).toBeFunction()
    release?.()
  }))

test("a paused owner blocks activation but a dead owner's lease can be recovered", () =>
  withDirectories(async (directory, home) => {
    const owner = await manualProcess(directory, home)
    try {
      expect(owner.status).toBe("held")
      if (process.platform !== "win32") owner.process.kill("SIGSTOP")
      await expect(FreeModePreference.set(directory, true, [], home)).rejects.toBeInstanceOf(FreeModePreference.Busy)
    } finally {
      owner.process.kill("SIGKILL")
      await owner.process.exited
    }
    await FreeModePreference.set(directory, true, [], home)
    expect(FreeModePreference.enterManual(directory, home)).toBeUndefined()
  }))

test("simultaneous changes cannot overwrite one another's decision", () =>
  withDirectories(async (directory, home) => {
    const enable = FreeModePreference.set(directory, true, ["winner"], home)
    await expect(FreeModePreference.set(directory, false, [], home)).rejects.toBeInstanceOf(FreeModePreference.Busy)
    expect(FreeModePreference.enterManual(directory, home)).toBeUndefined()
    await enable
    expect(await FreeModePreference.get(directory, home)).toEqual({ enabled: true, pins: ["winner"] })
  }))

test("manual inference fails closed for an unreadable setting without leaking a lease", () =>
  withDirectories(async (directory, home) => {
    await FreeModePreference.set(directory, false, [], home)
    const settings = path.join(home, "free-mode")
    const files = await readdir(settings)
    const target = files.find((file) => file.endsWith(".json"))!
    await writeFile(path.join(settings, target), "not valid JSON")
    expect(() => FreeModePreference.enterManual(directory, home)).toThrow()
    expect(await readdir(path.join(settings, `${target}.leases`))).toEqual([])
    await FreeModePreference.set(directory, true, [], home)
    expect(FreeModePreference.enterManual(directory, home)).toBeUndefined()
  }))
