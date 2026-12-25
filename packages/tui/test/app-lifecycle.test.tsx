import { expect, mock, test } from "bun:test"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { waitFor } from "./fixture/frame"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

test("SIGHUP clears title and disposes scoped resources once", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const titles: string[] = []
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    titles.push(title)
    setTitle(title)
  }
  const listeners = new Set(process.listeners("SIGHUP"))
  const events = createEventSource()
  const calls = createFetch()
  const prevExitCode = process.exitCode
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let disposes = 0

  process.exitCode = undefined
  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {
            disposes++
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )
    await ready
    process.emit("SIGHUP")
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(titles.at(-1)).toBe("")
    expect(disposes).toBe(1)
    expect(process.exitCode as unknown).toBe(129)
    expect(process.listeners("SIGHUP").every((listener) => listeners.has(listener))).toBe(true)
  } finally {
    process.exitCode = prevExitCode
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("SIGTERM tears down the renderer for attach-style signal handling", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const titles: string[] = []
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    titles.push(title)
    setTitle(title)
  }
  const listeners = new Set(process.listeners("SIGTERM"))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  const prevExitCode = process.exitCode
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.exitCode = undefined
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )
    await ready
    setup.renderer.console.getCachedLogs = () => "should not be printed"
    // Call the registered handler directly to avoid triggering other process-level
    // SIGTERM listeners (e.g. the test runner) in the same process.
    const handler = process.listeners("SIGTERM").find((l) => (l as any).__ocTuiSignal === true)
    if (!handler) throw new Error("expected SIGTERM handler")
    ;(handler as () => void)()
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(titles.at(-1)).toBe("")
    expect(process.listeners("SIGTERM").every((listener) => listeners.has(listener))).toBe(true)
    expect(process.exitCode as unknown).toBe(143)
    expect(stderr).not.toContain("renderer destroyed unexpectedly")
    expect(stderr).not.toContain("Renderer console cache:")
  } finally {
    process.exitCode = prevExitCode
    process.stderr.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("intentional SIGHUP exit does not dump renderer console cache", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  const prevExitCode = process.exitCode
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.exitCode = undefined
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )
    await ready
    setup.renderer.console.getCachedLogs = () => "noise that should not be printed on clean exit"
    process.emit("SIGHUP")
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(stderr).not.toContain("Renderer console cache:")
    expect(stderr).not.toContain("noise that should not be printed on clean exit")
    expect(process.exitCode as unknown).toBe(129)
  } finally {
    process.exitCode = prevExitCode
    process.stderr.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("handler failures restore the terminal and report cached console logs", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    setup.renderer.console.getCachedLogs = () => "cached console failure"
    expect(setup.renderer.listenerCount("handler:error")).toBeGreaterThan(0)
    setup.renderer.emit("handler:error", { error: new Error("handler failed"), event: undefined })
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(stderr).toContain("handler failed")
    expect(stderr).toContain("cached console failure")
  } finally {
    process.stderr.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("unexpected renderer destroy reports cached console logs instead of exiting silently", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  const prevExitCode = process.exitCode
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.exitCode = undefined
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    setup.renderer.console.getCachedLogs = () => "native session closed unexpectedly"
    // Simulate opentui's native-session closed path: renderer destroys itself
    // without an application exit reason (B2 in silent-crash-diagnosis.md).
    setup.renderer.destroy()
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(stderr).toContain("renderer destroyed unexpectedly")
    expect(stderr).toContain("Renderer console cache:")
    expect(stderr).toContain("native session closed unexpectedly")
    expect(process.exitCode as unknown).toBe(1)
  } finally {
    process.exitCode = prevExitCode
    process.stderr.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("unexpected renderer destroy waits for renderer.closed before resolving", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  const prevExitCode = process.exitCode
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let settleClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    settleClosed = resolve
  })

  process.exitCode = undefined
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    Object.defineProperty(setup.renderer, "closed", { get: () => closed, configurable: true })

    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    setup.renderer.console.getCachedLogs = () => "native session closed unexpectedly"
    setup.renderer.destroy()

    let done = false
    void task.then(
      () => {
        done = true
      },
      () => {
        done = true
      },
    )
    await Bun.sleep(50)
    expect(done).toBe(false)
    expect(stderr).not.toContain("renderer destroyed unexpectedly")

    settleClosed()
    await task

    expect(stderr).toContain("renderer destroyed unexpectedly")
    expect(stderr).toContain("Renderer console cache:")
    expect(process.exitCode as unknown).toBe(1)
  } finally {
    process.exitCode = prevExitCode
    process.stderr.write = originalWrite
    settleClosed?.()
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("empty-string cliErrorMessage falls back to formatted error", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  const originalWrite = process.stderr.write.bind(process.stderr)
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    // UICancelledError's cliErrorMessage is "" (empty string). The TUI must not
    // treat that as a usable message and print only a blank line.
    setup.renderer.emit("handler:error", { error: { _tag: "UICancelledError" }, event: undefined })
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(stderr).toContain("UICancelledError")
    expect(stderr.trim()).not.toBe("")
  } finally {
    process.stderr.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

type SessionExit =
  | "command"
  | "home"
  | "error"
  | "destroy"
  | "signal"
  | "signal-during-command"
  | "signal-during-plugin-dispose"

async function runSessionExit(mode: SessionExit) {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch((url) => {
    if (url.pathname === "/session")
      return json([
        {
          id: "dummy",
          title: "Demo session",
          slug: "dummy",
          projectID: "project",
          directory,
          version: "0.0.0-test",
          time: { created: 0, updated: 0 },
        },
      ])
    // The session route bounces back home when the detail request fails, which would clear
    // the epilogue before app.exit prints it.
    if (url.pathname === "/session/dummy")
      return json({
        id: "dummy",
        title: "Demo session",
        slug: "dummy",
        projectID: "project",
        directory,
        version: "0.0.0-test",
        time: { created: 0, updated: 0 },
      })
  })
  const originalWrite = process.stdout.write.bind(process.stdout)
  const originalErrorWrite = process.stderr.write.bind(process.stderr)
  const previousExitCode = process.exitCode
  let stdout = ""
  let stderr = ""
  let task: Promise<unknown> | undefined
  const order: string[] = []
  const closedGate = Promise.withResolvers<void>()
  const disposeGate = Promise.withResolvers<void>()
  const disposeStarted = Promise.withResolvers<void>()
  const gateTeardown = mode === "command" || mode === "signal-during-command" || mode === "signal-during-plugin-dispose"
  let externalFallback = false
  const externalSignal = () => {
    // Model the CLI forwarder without calling process.exit in the test process.
    if (typeof process.exitCode !== "number" || process.exitCode === 0) process.exitCode = 143
    if (process.listeners("SIGHUP").some((listener) => "__ocTuiSignal" in listener)) process.emit("SIGHUP", "SIGHUP")
    else externalFallback = true
  }
  const nativeClosed = setup.renderer.closed
  const closed = Promise.all([nativeClosed, closedGate.promise]).then(() => {
    order.push("renderer.closed")
  })
  let api: TuiPluginApi | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.exitCode = 0
  process.stdout.write = ((chunk: string | Uint8Array) => {
    if (String(chunk).includes("silvercode -s dummy")) order.push("epilogue")
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write

  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    if (mode === "signal-during-plugin-dispose") process.once("SIGTERM", externalSignal)
    if (gateTeardown) Object.defineProperty(setup.renderer, "closed", { get: () => closed, configurable: true })
    const { run } = await import("../src/app")
    task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: { continue: true },
        pluginHost: {
          async start(input) {
            api = input.api
            started()
          },
          async dispose() {
            disposeStarted.resolve()
            if (gateTeardown) await disposeGate.promise
            order.push("plugin disposed")
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    await waitFor(setup, () => setup.captureCharFrame().includes("Demo session") || undefined)
    expect(api?.route.current).toMatchObject({ name: "session", params: { sessionID: "dummy" } })
    switch (mode) {
      case "home":
        api?.route.navigate("home")
        await waitFor(setup, () => api?.route.current.name === "home" || undefined)
        api?.keymap.dispatchCommand("app.exit")
        break
      case "error":
        setup.renderer.emit("handler:error", { error: new Error("handler failed in session"), event: undefined })
        break
      case "destroy":
        setup.renderer.destroy()
        break
      case "signal":
        process.emit("SIGTERM")
        break
      case "signal-during-plugin-dispose":
      case "signal-during-command":
      case "command":
        api?.keymap.dispatchCommand("app.exit")
        await nativeClosed
        expect(order).toEqual([])
        if (mode === "signal-during-command") process.emit("SIGTERM")
        closedGate.resolve()
        await disposeStarted.promise
        expect(order).toEqual(["renderer.closed"])
        if (mode === "signal-during-plugin-dispose") {
          process.emit("SIGTERM")
          expect(externalFallback).toBe(true)
          expect(process.exitCode as unknown).toBe(143)
        }
        disposeGate.resolve()
        break
    }
    await task
    return { stdout, stderr, order, exitCode: process.exitCode as unknown }
  } finally {
    process.off("SIGTERM", externalSignal)
    closedGate.resolve()
    disposeGate.resolve()
    try {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await nativeClosed
      await task?.catch(() => {})
    } finally {
      process.exitCode = previousExitCode ?? 0
      process.stdout.write = originalWrite
      process.stderr.write = originalErrorWrite
      mock.restore()
    }
  }
}

test("app.exit prints the session epilogue after scoped cleanup", async () => {
  const { stdout, order } = await runSessionExit("command")
  expect(stdout).toContain("Demo session")
  expect(stdout).toContain("silvercode -s dummy")
  expect(order).toEqual(["renderer.closed", "plugin disposed", "epilogue"])
})

test.each([
  { mode: "home", exitCode: 0, error: undefined },
  { mode: "error", exitCode: 1, error: "handler failed in session" },
  { mode: "destroy", exitCode: 1, error: "renderer destroyed unexpectedly" },
  { mode: "signal", exitCode: 143, error: undefined },
  { mode: "signal-during-command", exitCode: 143, error: undefined },
  { mode: "signal-during-plugin-dispose", exitCode: 143, error: undefined },
] as const)("session exit via $mode does not print the epilogue", async ({ mode, exitCode, error }) => {
  const result = await runSessionExit(mode)
  expect(result.stdout).not.toContain("Demo session")
  expect(result.stdout).not.toContain("silvercode -s dummy")
  expect(result.exitCode).toBe(exitCode)
  if (error) expect(result.stderr).toContain(error)
})

test("app lifts the key emitter listener cap for keyboard and paste hooks", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    // Node's default cap is 10 listeners per event, and useKeyboard/usePaste each mount one on
    // this shared emitter, so a plain `expect(...getMaxListeners()).toBe(0)` already fails
    // without the fix. Mounting past the cap must stay silent as well.
    expect(setup.renderer.keyInput.getMaxListeners()).toBe(0)
    const added = Array.from({ length: 11 }, () => () => {})
    for (const listener of added) setup.renderer.keyInput.on("keypress", listener)
    expect(setup.renderer.keyInput.listenerCount("keypress")).toBeGreaterThan(10)

    let warned = false
    const onWarning = (warning: Error) => {
      if (warning.name === "MaxListenersExceededWarning") warned = true
    }
    process.on("warning", onWarning)
    setup.renderer.keyInput.on("keypress", () => {})
    await new Promise((resolve) => setImmediate(resolve))
    process.off("warning", onWarning)
    expect(warned).toBe(false)

    for (const listener of added) setup.renderer.keyInput.off("keypress", listener)
    process.emit("SIGHUP")
    await task
    expect(setup.renderer.isDestroyed).toBe(true)
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})
