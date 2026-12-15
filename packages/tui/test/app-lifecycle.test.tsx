import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { waitUntil } from "./fixture/frame"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

let previousExitCode: typeof process.exitCode
beforeEach(() => {
  previousExitCode = process.exitCode
  // Bun retains a previous numeric exit code when assigned undefined.
  process.exitCode = 0
})
afterEach(() => {
  process.exitCode = previousExitCode ?? 0
})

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
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let disposes = 0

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
    setup.renderer.console.getCachedLogs = () => "noise that should not be printed on clean exit"
    process.emit("SIGHUP")
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(stderr).not.toContain("Renderer console cache:")
    expect(stderr).not.toContain("noise that should not be printed on clean exit")
    expect(process.exitCode as unknown).toBe(129)
  } finally {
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
  let stderr = ""
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let settleClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    settleClosed = resolve
  })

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

test("app.exit prints the session epilogue after scoped cleanup", async () => {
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
    // Let the session hydrate through the real route without bouncing back
    // home when one of its detail requests fails.
    if (["/session/dummy/todo", "/session/dummy/diff", "/session/dummy/message"].includes(url.pathname))
      return json([])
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
  let stdout = ""
  let disposed = false
  let printedBeforeDisposal = false
  let api: TuiPluginApi | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text = String(chunk)
    if (text.includes("silvercode -s dummy") && !disposed) printedBeforeDisposal = true
    stdout += text
    return true
  }) as typeof process.stdout.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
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
            disposed = true
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    await waitUntil(() => api?.route.current.name === "session" && api.state.session.get("dummy")?.title === "Demo session")
    await setup.renderOnce()
    api?.keymap.dispatchCommand("app.exit")
    await task

    expect(stdout).toContain("Demo session")
    expect(stdout).toContain("silvercode -s dummy")
    expect(disposed).toBe(true)
    expect(printedBeforeDisposal).toBe(false)
  } finally {
    process.stdout.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("fatal bootstrap after session mount does not print the session epilogue", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  let failBootstrap = false
  const calls = createFetch((url) => {
    if (failBootstrap && url.pathname === "/config/providers") return json({ message: "provider probe failed" }, { status: 500 })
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
    // Let the session hydrate through the real route without bouncing back
    // home when one of its detail requests fails.
    if (["/session/dummy/todo", "/session/dummy/diff", "/session/dummy/message"].includes(url.pathname))
      return json([])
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
  let stdout = ""
  let disposed = false
  let printedBeforeDisposal = false
  let api: TuiPluginApi | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text = String(chunk)
    if (text.includes("silvercode -s dummy") && !disposed) printedBeforeDisposal = true
    stdout += text
    return true
  }) as typeof process.stdout.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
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
            disposed = true
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    await waitUntil(() => api?.route.current.name === "session" && api.state.session.get("dummy")?.title === "Demo session")
    await setup.renderOnce()
    failBootstrap = true
    events.emit({ directory, payload: { id: "evt_fatal_reboot", type: "server.instance.disposed", properties: { directory } } })
    await task

    expect(process.exitCode).toBe(1)
    expect(stdout).not.toContain("silvercode -s dummy")
    expect(disposed).toBe(true)
    expect(printedBeforeDisposal).toBe(false)
  } finally {
    process.stdout.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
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
