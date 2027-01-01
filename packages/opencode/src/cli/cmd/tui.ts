import { cmd } from "@/cli/cmd/cmd"
import { Rpc } from "@/util/rpc"
import { type rpc } from "../tui/worker"
import { createTuiWorker, type WorkerExit } from "../tui/worker-process"
import path from "path"
import { fileURLToPath } from "url"
import { UI } from "@/cli/ui"
import { errorMessage } from "@opencode-ai/tui/util/error"
import { withTimeout } from "@/util/timeout"
import { withNetworkOptions, resolveNetworkOptionsNoConfig, hasArg } from "@/cli/network"
import { Filesystem } from "@/util/filesystem"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import type { EventSource } from "@opencode-ai/tui/context/sdk"
import { workerErrorToastEvent } from "@/cli/tui/worker-error-toast"
import type { WorkerErrorReport } from "@/cli/tui/worker"
import { writeHeapSnapshot } from "v8"
import { ServerAuth } from "@/server/auth"
import { validateSession } from "../tui/validate-session"
import { win32InstallCtrlCGuard } from "@opencode-ai/tui/terminal-win32"

declare global {
  const OPENCODE_WORKER_PATH: string
}

type RpcClient = ReturnType<typeof Rpc.client<typeof rpc>>

function createWorkerFetch(client: RpcClient): typeof fetch {
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const body = request.body ? await request.text() : undefined
    const result = await client.call("fetch", {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body,
    })
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    })
  }
  return fn as typeof fetch
}

function createEventSource(client: RpcClient): EventSource {
  return {
    subscribe: async (handler) => {
      const offGlobal = client.on<GlobalEvent>("global.event", (e) => {
        handler(e)
      })
      // Surface worker-internal defects (unhandled rejections, uncaught
      // exceptions) as TUI toasts instead of a frozen footer (#396).
      const offWorkerError = client.on<WorkerErrorReport>("worker.error", (e) => {
        handler(workerErrorToastEvent(e))
      })
      return () => {
        offGlobal()
        offWorkerError()
      }
    },
  }
}

async function target() {
  if (typeof OPENCODE_WORKER_PATH !== "undefined") return OPENCODE_WORKER_PATH
  const dist = new URL("./cli/tui/worker.js", import.meta.url)
  if (await Filesystem.exists(fileURLToPath(dist))) return dist
  return new URL("../tui/worker.ts", import.meta.url)
}

async function input(value?: string) {
  const piped = process.stdin.isTTY ? undefined : await Bun.stdin.text()
  if (!value) return piped
  if (!piped) return value
  return piped + "\n" + value
}

export function resolveThreadDirectory(project?: string, envPWD = process.env.PWD, cwd = process.cwd()) {
  const root = Filesystem.resolve(envPWD ?? cwd)
  if (project) return Filesystem.resolve(path.isAbsolute(project) ? project : path.join(root, project))
  return Filesystem.resolve(cwd)
}

export const TuiThreadCommand = cmd({
  command: "$0 [project]",
  describe: "start silvercode tui",
  builder: (yargs) =>
    withNetworkOptions(yargs)
      .positional("project", {
        type: "string",
        describe: "path to start silvercode in",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        type: "string",
        describe: "session id to continue",
      })
      .option("fork", {
        type: "boolean",
        describe: "fork the session when continuing (use with --continue or --session)",
      })
      .option("prompt", {
        type: "string",
        describe: "prompt to use",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      })
      .option("auto", {
        type: "boolean",
        describe: "auto-approve permissions that are not explicitly denied (dangerous!)",
        default: false,
      })
      .option("yolo", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("mini", {
        type: "boolean",
        describe: "start the minimal interactive interface",
        default: false,
      })
      .option("replay", {
        type: "boolean",
        hidden: true,
      })
      .option("no-replay", {
        type: "boolean",
        describe: "disable mini session history replay on resume and after resize",
      })
      .option("replay-limit", {
        type: "number",
        describe: "cap visible mini replay to the newest N messages",
      })
      .option("factory-default", {
        type: "boolean",
        describe: "reset user-level config, data, state, and cache to factory defaults, then exit",
      })
      .option("dry-run", {
        type: "boolean",
        describe: "with --factory-default, print what would be removed without removing",
      })
      .option("yes", {
        type: "boolean",
        alias: ["y"],
        describe: "with --factory-default, skip the confirmation prompt",
      })
      .option("demo", {
        type: "boolean",
        hidden: true,
      }),
  handler: async (args) => {
    if (args.replay === true) {
      UI.error("--replay is not supported; replay is enabled by default")
      process.exitCode = 1
      return
    }
    const noReplay = args.replay === false || args.noReplay === true

    if (args.mini) {
      const network = ["--port", "--hostname", "--mdns", "--no-mdns", "--mdns-domain", "--cors"].find((option) =>
        process.argv.some((arg) => arg === option || arg.startsWith(option + "=")),
      )
      if (network) {
        UI.error(`${network} cannot be used with --mini`)
        process.exitCode = 1
        return
      }

      const { runMini } = await import("./run")
      await runMini({
        directory: resolveThreadDirectory(args.project),
        continue: args.continue,
        session: args.session,
        fork: args.fork,
        model: args.model,
        agent: args.agent,
        prompt: args.prompt,
        replay: noReplay ? false : undefined,
        replayLimit: args.replayLimit,
        demo: args.demo,
      })
      return
    }

    const unsupported = [
      ["--no-replay", noReplay],
      ["--replay-limit", args.replayLimit !== undefined],
      ["--demo", args.demo !== undefined],
    ].find((entry) => entry[1])?.[0]
    if (unsupported) {
      UI.error(`${unsupported} requires --mini`)
      process.exitCode = 1
      return
    }

    const unguard = win32InstallCtrlCGuard()
    try {
      const { TuiConfig } = await import("@/config/tui")
      if (args.fork && !args.continue && !args.session) {
        UI.error("--fork requires --continue or --session")
        process.exitCode = 1
        return
      }

      const next = resolveThreadDirectory(args.project)
      const file = await target()
      try {
        process.chdir(next)
      } catch {
        UI.error("Failed to change directory to " + next)
        return
      }
      const cwd = Filesystem.resolve(process.cwd())
      const workerFile = typeof file === "string" ? file : fileURLToPath(file)
      const network = resolveNetworkOptionsNoConfig(args)
      const external = hasArg("--port") || hasArg("--hostname") || network.mdns === true
      const headers = external ? ServerAuth.headers() : undefined

      let client!: RpcClient
      let stopped = false
      let workerExited = false
      let stop!: () => Promise<void>
      const workerLogs: string[] = []
      const flushWorkerLogs = () => {
        if (workerLogs.length === 0) return
        process.stderr.write(workerLogs.join("\n") + "\n")
        workerLogs.length = 0
      }
      const forwardSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
      const signalHandlers = new Map<(typeof forwardSignals)[number], () => void>()
      const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      const worker = createTuiWorker(workerFile, {
        cwd,
        env,
        log: (message) => {
          workerLogs.push(message)
        },
        onRestart: async () => {
          if (!external) return
          const result = await client.call("server", network)
          network.port = Number(new URL(result.url).port) || network.port
        },
        onExit: (exit: WorkerExit) => {
          if (stopped || workerExited) return
          workerExited = true
          workerLogs.push(
            `Bun worker stopped unexpectedly (${exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code ?? "unknown"}`})`,
          )
          process.exitCode = 1
          // Trigger graceful TUI shutdown so buffered logs print after terminal restore.
          // Remove tui.ts signal handlers first so they don't abruptly exit or
          // overwrite the failure exit code while the TUI is shutting down.
          for (const [s, h] of signalHandlers) process.off(s, h)
          signalHandlers.clear()
          const hasTui = process.listeners("SIGHUP").some((fn) => (fn as any).__ocTuiSignal === true)
          let emitted = false
          if (hasTui) {
            try {
              emitted = process.emit("SIGHUP", "SIGHUP")
            } catch {}
          }
          if (!emitted) {
            // No TUI SIGHUP handler (startup/shutdown window): worker is already
            // dead, so flush buffered logs and exit without waiting for RPC shutdown.
            flushWorkerLogs()
            process.exit(typeof process.exitCode === "number" ? process.exitCode : 1)
          }
          // If emitted, the TUI shuts down gracefully; run() resolves and the
          // finally block stops/cleans up and flushes logs, then exits.
        },
      })
      client = Rpc.client<typeof rpc>(worker)
      const reload = () => {
        client.call("reload", undefined).catch(() => {})
      }
      process.on("SIGUSR2", reload)

      stop = async () => {
        if (stopped) return
        stopped = true
        process.off("SIGUSR2", reload)
        for (const [signal, handler] of signalHandlers) process.off(signal, handler)
        signalHandlers.clear()
        if (workerExited) return
        await withTimeout(client.call("shutdown", undefined), 5000).catch(() => {})
        await worker.terminate()
      }

      for (const signal of forwardSignals) {
        // Preserve the expected signal exit code, then ask the TUI to shut down
        // gracefully so terminal teardown can complete.  Emitting SIGHUP reuses
        // the app.tsx signal handler (which destroys the renderer) when it is
        // already registered; if no TUI handler exists yet (startup/shutdown
        // window) we fall back to stopping the worker and exiting directly.
        const handler = () => {
          const code = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129
          if (typeof process.exitCode !== "number" || process.exitCode === 0) process.exitCode = code
          for (const [s, h] of signalHandlers) process.off(s, h)
          signalHandlers.clear()
          const hasTui = process.listeners("SIGHUP").some((fn) => (fn as any).__ocTuiSignal === true)
          let emitted = false
          if (hasTui) {
            try {
              emitted = process.emit("SIGHUP", "SIGHUP")
            } catch {}
          }
          if (!emitted) {
            void stop().finally(() => {
              flushWorkerLogs()
              process.exit(typeof process.exitCode === "number" ? process.exitCode : code)
            })
          }
          // If emitted, the TUI shuts down gracefully; run() resolves and the
          // finally block stops the worker, flushes logs, and exits.
        }
        try {
          process.on(signal, handler)
          signalHandlers.set(signal, handler)
        } catch {}
      }

      const prompt = await input(args.prompt)
      const config = await TuiConfig.get()
      const transport = external
        ? {
            url: (await client.call("server", network)).url,
            fetch: undefined,
            events: undefined,
            headers,
          }
        : {
            url: "http://opencode.internal",
            fetch: createWorkerFetch(client),
            events: createEventSource(client),
          }

      if (external) network.port = Number(new URL(transport.url).port) || network.port

      try {
        await validateSession({
          url: transport.url,
          sessionID: args.session,
          directory: cwd,
          fetch: transport.fetch,
          headers,
        })
      } catch (error) {
        UI.error(errorMessage(error))
        process.exitCode = 1
        return
      }

      try {
        const { Effect } = await import("effect")
        const { run } = await import("../tui/layer")
        const { createLegacyTuiPluginHost } = await import("@/plugin/tui/runtime")
        await Effect.runPromise(
          run({
            url: transport.url,
            memory: async (input) => client.call("memory", input),
            async onSnapshot() {
              const tui = writeHeapSnapshot("tui.heapsnapshot")
              const server = await client.call("snapshot", undefined)
              return [tui, server]
            },
            config,
            pluginHost: createLegacyTuiPluginHost(),
            directory: cwd,
            fetch: transport.fetch,
            headers: transport.headers,
            events: transport.events,
            args: {
              continue: args.continue,
              sessionID: args.session,
              agent: args.agent,
              model: args.model,
              prompt,
              fork: args.fork,
              auto: args.auto || args.yolo || args["dangerously-skip-permissions"],
            },
          }),
        )
      } finally {
        await stop()
        flushWorkerLogs()
      }
    } finally {
      try {
        unguard?.()
      } catch {}
    }
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 0)
  },
})
