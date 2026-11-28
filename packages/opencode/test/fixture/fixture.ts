import { $ } from "bun"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Context, Layer } from "effect"
import type * as PlatformError from "effect/PlatformError"
import type * as Scope from "effect/Scope"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import type { Config } from "@/config/config"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceBootstrap } from "../../src/project/bootstrap-service"
import type { InstanceContext } from "../../src/project/instance-context"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { InstanceStore } from "../../src/project/instance-store"
import { TEST_GIT_CONFIG } from "../../../core/test/fixture/git"
import { TestLLMServer } from "../lib/llm-server"

const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
export const testInstanceStoreLayer = LayerNode.compile(InstanceStore.node, [
  [InstanceStore.bootstrapNode, noopBootstrap],
])

export async function provideTestInstance<R>(input: {
  directory: string
  init?: Effect.Effect<void>
  fn: (ctx: InstanceContext) => R
}) {
  const ctx = await InstanceRuntime.load({ directory: input.directory })
  try {
    if (input.init) await Effect.runPromise(input.init.pipe(Effect.provideService(InstanceRef, ctx)))
    return await input.fn(ctx)
  } finally {
    await InstanceRuntime.disposeInstance(ctx)
  }
}

export async function withTestInstance<R>(input: { directory: string; fn: (ctx: InstanceContext) => R }) {
  return input.fn(await InstanceRuntime.load({ directory: input.directory }))
}

export async function reloadTestInstance(input: { directory: string }) {
  return InstanceRuntime.reloadInstance(input)
}

export async function disposeAllInstances() {
  const spans: FixtureSpans = {}
  const cycle = ++fixtureCycle
  emitFixtureTiming("begin", "instances", cycle)
  await timed(spans, "disposeAll", () => InstanceRuntime.disposeAllInstances())
  emitFixtureTiming("end", "instances", cycle, spans)
}

// Strip null bytes from paths (defensive fix for CI environment issues)
function sanitizePath(p: string): string {
  return p.replace(/\0/g, "")
}

function exists(dir: string) {
  return fs
    .stat(dir)
    .then(() => true)
    .catch(() => false)
}

function clean(dir: string) {
  return fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  })
}

// Diagnostic for #872: emit paired [fixture-timing] begin/end lines per
// tmpdir lifecycle. Lines go to the streamed CI step log (the junit
// artifact's properties are reporter-owned, so measurements cannot be
// attached there). Each end-line value is the wall duration of one
// sequential phase within a single lifecycle; lines are not a partition of
// testcase time and are not deduplicated across tests running concurrently
// in the same file process. fs.rm exposes no retry count, so the whole
// delete span is labeled as "rm". File attribution uses Bun.main:
// process.argv[1] is stale under serial multi-file bun test runs (pinned
// 1.3.14 reproduction: argv[1] names the first file the process ran and
// stays stale for every subsequent file). A begin line without its end
// line marks an incomplete cycle (e.g. a hung phase); which phase hung is
// not identified.
type FixtureSpans = Record<string, number>

let fixtureCycle = 0

function emitFixtureTiming(event: "begin" | "end", kind: string, cycle: number, spans?: FixtureSpans) {
  const payload: Record<string, unknown> = { event, kind, platform: process.platform, file: Bun.main, cycle }
  if (spans) {
    const ms: FixtureSpans = {}
    for (const [key, value] of Object.entries(spans)) ms[key] = Math.round(value * 1000) / 1000
    payload.ms = ms
  }
  console.log("[fixture-timing] " + JSON.stringify(payload))
}

async function timed<T>(spans: FixtureSpans, key: string, fn: () => Promise<T> | T): Promise<T> {
  const started = performance.now()
  try {
    return await fn()
  } finally {
    spans[key] = (spans[key] ?? 0) + (performance.now() - started)
  }
}

function timedFx<A, E, R>(spans: FixtureSpans, key: string, fx: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  const started = performance.now()
  return fx.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        spans[key] = (spans[key] ?? 0) + (performance.now() - started)
      }),
    ),
  )
}

async function stop(dir: string) {
  if (!(await exists(dir))) return
  await $`git fsmonitor--daemon stop`.cwd(dir).quiet().nothrow()
}

type TmpDirOptions<T> = {
  git?: boolean
  config?: Partial<ConfigV1.Info>
  init?: (dir: string) => Promise<T>
  dispose?: (dir: string) => Promise<T>
}
export async function tmpdir<T>(options?: TmpDirOptions<T>) {
  const spans: FixtureSpans = {}
  const cycle = ++fixtureCycle
  emitFixtureTiming("begin", options?.git ? "git" : "nogit", cycle)
  const dirpath = sanitizePath(path.join(os.tmpdir(), "opencode-test-" + Math.random().toString(36).slice(2)))
  await timed(spans, "mkdir", () => fs.mkdir(dirpath, { recursive: true }))
  if (options?.git) {
    await timed(spans, "gitInit", () => $`git -c core.fsmonitor=false init --quiet`.cwd(dirpath).quiet())
    await timed(spans, "gitConfig", () => fs.appendFile(path.join(dirpath, ".git", "config"), TEST_GIT_CONFIG))
    await timed(spans, "gitCommit", () =>
      $`git -c core.fsmonitor=false -c commit.gpgsign=false commit --quiet --allow-empty -m "root commit ${dirpath}"`
        .cwd(dirpath)
        .quiet(),
    )
  }
  if (options?.config) {
    await timed(spans, "configWrite", () =>
      Bun.write(
        path.join(dirpath, "opencode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          ...options.config,
        }),
      ),
    )
  }
  const realpath = sanitizePath(await timed(spans, "realpath", () => fs.realpath(dirpath)))
  const extra = await timed(spans, "init", () => options?.init?.(realpath))
  const result = {
    [Symbol.asyncDispose]: async () => {
      try {
        await timed(spans, "dispose", () => options?.dispose?.(realpath))
      } finally {
        if (options?.git) await timed(spans, "stop", () => stop(realpath).catch(() => undefined))
        await timed(spans, "rm", () => clean(realpath).catch(() => undefined))
        emitFixtureTiming("end", options?.git ? "git" : "nogit", cycle, spans)
      }
    },
    path: realpath,
    extra: extra as T,
  }
  return result
}

/** Effectful scoped tmpdir. Cleaned up when the scope closes. Make sure these stay in sync */
export function tmpdirScoped<E = never, R = never>(options?: {
  git?: boolean
  config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>)
  init?: (directory: string) => Effect.Effect<void, E, R>
}) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const spans: FixtureSpans = {}
    const cycle = ++fixtureCycle
    emitFixtureTiming("begin", options?.git ? "git" : "nogit", cycle)
    const dirpath = sanitizePath(path.join(os.tmpdir(), "opencode-test-" + Math.random().toString(36).slice(2)))
    yield* timedFx(
      spans,
      "mkdir",
      Effect.promise(() => fs.mkdir(dirpath, { recursive: true })),
    )
    const dir = sanitizePath(
      yield* timedFx(
        spans,
        "realpath",
        Effect.promise(() => fs.realpath(dirpath)),
      ),
    )

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (options?.git) await timed(spans, "stop", () => stop(dir).catch(() => undefined))
        await timed(spans, "rm", () => clean(dir).catch(() => undefined))
        emitFixtureTiming("end", options?.git ? "git" : "nogit", cycle, spans)
      }),
    )

    const git = (...args: string[]) =>
      Effect.scoped(
        spawner
          .spawn(ChildProcess.make("git", args, { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
          .pipe(Effect.flatMap((handle) => handle.exitCode)),
      )

    if (options?.git) {
      yield* timedFx(spans, "gitInit", git("-c", "core.fsmonitor=false", "init", "--quiet"))
      yield* timedFx(
        spans,
        "gitConfig",
        Effect.promise(() => fs.appendFile(path.join(dir, ".git", "config"), TEST_GIT_CONFIG)),
      )
      yield* timedFx(
        spans,
        "gitCommit",
        git(
          "-c",
          "core.fsmonitor=false",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          `root commit ${dir}`,
        ),
      )
    }

    if (options?.config) {
      const resolved = typeof options.config === "function" ? options.config() : options.config
      yield* timedFx(
        spans,
        "configWrite",
        Effect.promise(() =>
          fs.writeFile(
            path.join(dir, "opencode.json"),
            JSON.stringify({ $schema: "https://opencode.ai/config.json", ...resolved }),
          ),
        ),
      )
    }

    if (options?.init) yield* timedFx(spans, "init", options.init(dir))

    return dir
  })
}

export const provideInstance =
  (directory: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | InstanceStore.Service> =>
    InstanceStore.Service.use((store) => store.provide({ directory }, self))

export const provideInstanceEffect =
  (directory: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | InstanceStore.Service> =>
    InstanceStore.Service.use((store) => store.provide({ directory }, self))

export const reloadInstance = (input: InstanceStore.LoadInput) =>
  InstanceStore.Service.use((store) => store.reload(input))

export const disposeAllInstancesEffect = InstanceStore.Service.use((store) => store.disposeAll())

export function provideTmpdirInstance<A, E, R>(
  self: (path: string) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>) },
) {
  return Effect.gen(function* () {
    const path = yield* tmpdirScoped(options)
    return yield* self(path).pipe(provideInstance(path))
  }).pipe(Effect.provide(testInstanceStoreLayer))
}

export class TestInstance extends Context.Service<TestInstance, { readonly directory: string }>()("@test/Instance") {}

export const requireInstance = Effect.gen(function* () {
  const instance = yield* InstanceRef
  if (!instance) return yield* Effect.die(new Error("missing test instance"))
  return instance
})

export const withTmpdirInstance =
  <E2 = never, R2 = never>(options?: {
    git?: boolean
    config?: Partial<ConfigV1.Info> | (() => Partial<ConfigV1.Info>)
    init?: (directory: string) => Effect.Effect<void, E2, R2>
  }) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped(options)
      return yield* self.pipe(Effect.provideService(TestInstance, { directory }), provideInstanceEffect(directory))
    }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node)))

export function provideTmpdirServer<A, E, R>(
  self: (input: { dir: string; llm: TestLLMServer["Service"] }) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; config?: (url: string) => Partial<ConfigV1.Info> },
): Effect.Effect<
  A,
  E | PlatformError.PlatformError,
  R | TestLLMServer | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  return Effect.gen(function* () {
    const llm = yield* TestLLMServer
    return yield* provideTmpdirInstance((dir) => self({ dir, llm }), {
      git: options?.git,
      config: options?.config?.(llm.url),
    })
  })
}
