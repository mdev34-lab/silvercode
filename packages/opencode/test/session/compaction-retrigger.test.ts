import { expect } from "bun:test"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Effect, Layer } from "effect"
import { ToolCatalog } from "@/tool/catalog"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Git } from "@/git"
import { Image } from "@/image/image"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Question } from "@/question"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Session } from "@/session/session"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { Provider } from "@/provider/provider"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { Skill } from "@/skill"
import { Snapshot } from "@/snapshot"
import { SystemPrompt } from "@/session/system"
import { Todo } from "@/session/todo"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { Format } from "@/format"
import { TestInstance } from "../fixture/fixture"
import { TestLLMServer, reply, httpError } from "../lib/llm-server"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { Agent as AgentSvc } from "@/agent/agent"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in compaction escalation tests"),
    authenticate: () => Effect.die("unexpected MCP auth in compaction escalation tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in compaction escalation tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })
const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })
const root = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  ToolCatalog.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])
const testLayer = LayerNode.compile(LayerNode.group([root, testLLMServerNode]), [
  [SessionSummary.node, summary],
  [LSP.node, lsp],
  [MCP.node, mcp],
  [RuntimeFlags.node, runtimeFlags],
])
const it = testEffect(testLayer)

const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
const config = (url: string) => ({
  agent: {
    work: { finishTool: true },
    general: { finishTool: false },
    plan: { finishTool: false },
  },
  compaction: { auto: true, preserve_recent_tokens: 2_000 },
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 12_000, output: 1_000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: url },
    },
  },
})

const writeConfig = (directory: string, url: string) =>
  Effect.promise(() =>
    Bun.write(
      `${directory}/opencode.json`,
      JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config(url) }),
    ),
  )

const summaryRequests = (inputs: Record<string, unknown>[]) =>
  inputs.filter((body) => {
    const serialized = JSON.stringify(body)
    return serialized.includes("Create a new anchored summary") || serialized.includes("<prior-summary>")
  })

const overflowUsage = { input: 11_500, output: 100 }

it.instance(
  "overflow at step-finish runs exactly one automatic compaction before resuming work",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeConfig(directory, llm.url)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "single compaction" })
      // Reported usage is above the usable limit (12_000 context - 1_000 output = 11_000).
      yield* llm.push(reply().text("working on it").usage(overflowUsage).stop())
      yield* llm.pushMatch(({ body }) => summaryRequests([body]).length > 0, reply().text("summary").stop())
      yield* llm.push(reply().text("final answer").tool("finish", { reason: "success", result: "done" }).stop())
      const result = yield* awaitWithTimeout(
        prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: "do the work" }] }),
        "caller did not finish",
        "15 seconds",
      )
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
      expect(summaryRequests(yield* llm.inputs)).toHaveLength(1)
      expect(compactionParts).toHaveLength(1)
    }),
  30_000,
)

it.instance(
  "sustained overflow after a compaction does not stack further compaction passes",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeConfig(directory, llm.url)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "repeated compaction guard" })
      // Summaries are always answerable; extra ones would be consumed if the loop stacked passes.
      yield* llm.pushMatchRepeat(
        ({ body }) => summaryRequests([body]).length > 0,
        reply().text("A concise summary").stop().item(),
        5,
      )
      // Three overflowing generations the provider still answers, then an explicit finish.
      // Before the per-lineage bound each overflow scheduled another pass.
      for (const n of [1, 2, 3]) yield* llm.push(reply().text(`working-${n}`).usage(overflowUsage).stop())
      yield* llm.push(reply().text("done").tool("finish", { reason: "success", result: "done" }).stop())
      const result = yield* awaitWithTimeout(
        prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: "do the work" }] }),
        "caller did not finish",
        "20 seconds",
      )
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
      const inputs = yield* llm.inputs
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
      expect(summaryRequests(inputs)).toHaveLength(1)
      expect(compactionParts).toHaveLength(1)
      // All four work generations ran: the turn kept making progress after the one compaction.
      expect(inputs.length - summaryRequests(inputs).length).toBeGreaterThanOrEqual(3)
      // The scripted finish tool actually completed, and no request went unmatched.
      const finished = stored
        .flatMap((message) => message.parts)
        .some((part) => part.type === "tool" && part.tool === "finish" && part.state.status === "completed")
      expect(finished).toBe(true)
      expect(yield* llm.misses).toEqual([])
    }),
  30_000,
)

it.instance("review: two completed callers each get one compaction", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* writeConfig(directory, llm.url)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "two callers" })
    for (const n of [1, 2]) {
      yield* llm.push(reply().text(`work-part-${n}`).usage({ input: 11_500, output: 100 }).stop())
      yield* llm.pushMatch(({ body }) => summaryRequests([body]).length > 0, reply().text(`summary-${n}`).stop())
      yield* llm.push(reply().text(`answer-${n}`).tool("finish", { reason: "success", result: `done-${n}` }).stop())
      const result = yield* awaitWithTimeout(
        prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: `distinct-caller-${n}` }] }),
        "caller did not finish",
        "8 seconds",
      )
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
      const inputs = yield* llm.inputs
      expect(summaryRequests(inputs)).toHaveLength(n)
      expect(JSON.stringify(summaryRequests(inputs).at(-1))).toContain(`distinct-caller-${n}`)
    }
  }),
  22_000,
)

it.instance("review: hard overflow after compaction emits one terminal notification", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* writeConfig(directory, llm.url)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const events = yield* EventV2Bridge.Service
    const chat = yield* sessions.create({ title: "hard overflow" })
    const errors: Array<NonNullable<SessionV1.Assistant["error"]>> = []
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })
    yield* Effect.addFinalizer(() => off)
    yield* llm.push(reply().text("threshold overflow").usage({ input: 11_500, output: 100 }).stop())
    yield* llm.pushMatch(({ body }) => summaryRequests([body]).length > 0, reply().text("first summary").stop())
    yield* llm.push(
      httpError(400, {
        error: { message: "maximum context length exceeded", type: "invalid_request_error", code: "context_length_exceeded" },
      }),
    )
    const result = yield* awaitWithTimeout(
      prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: "work on a task" }] }),
      "caller did not settle",
      "8 seconds",
    )
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("error")
      expect(result.info.error?.name).toBe("ContextOverflowError")
    }
    expect(summaryRequests(yield* llm.inputs)).toHaveLength(1)
    expect(errors.map((x) => x.name)).toEqual(["ContextOverflowError"])
    // The saved error is the same typed payload the processor emitted.
    if (result.info.role === "assistant") expect(result.info.error).toEqual(errors[0])
    const messageText = errors[0]?.data && "message" in errors[0].data ? String(errors[0].data.message) : ""
    expect(messageText).not.toContain("after automatic compaction")
  }),
  18_000,
)

it.instance(
  "review: hard overflow after a completed step replays the turn",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* writeConfig(directory, llm.url)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "stale finish first site" })
      // Deterministic seed: an earlier turn completed via the finish tool, giving
      // the overflow compaction earlier context to summarize.
      yield* llm.push(reply().text("early answer").tool("finish", { reason: "success", result: "done" }).stop())
      const setup = yield* awaitWithTimeout(
        prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: "setup question" }] }),
        "setup caller did not finish",
        "15 seconds",
      )
      expect(setup.info.role).toBe("assistant")
      // Step 1 completes with a real tool call; the step-2 request is rejected
      // outright. Note: each generation gets a fresh assistant message from the
      // run loop, so the rejected step's own message never carries the completed
      // step's finish - this characterizes the replay behavior, not a stale read.
      yield* llm.push(reply().text("step one").tool("glob", { pattern: "*" }))
      yield* llm.push(
        httpError(400, {
          error: { message: "maximum context length exceeded", type: "invalid_request_error", code: "context_length_exceeded" },
        }),
      )
      yield* llm.pushMatch(({ body }) => summaryRequests([body]).length > 0, reply().text("A concise summary").stop())
      yield* llm.pushMatchRepeat(
        ({ body }) => summaryRequests([body]).length === 0,
        reply().text("ok").tool("finish", { reason: "success", result: "done" }).stop().item(),
        5,
      )
      const result = yield* awaitWithTimeout(
        prompt.prompt({ sessionID: chat.id, agent: "work", model, parts: [{ type: "text", text: "do the work" }] }),
        "caller did not settle",
        "20 seconds",
      )
      expect(result.info.role).toBe("assistant")
      // Hard first: the triggering caller finished cleanly - no error on its
      // answer, and the answer completed through the finish tool.
      if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
      expect(
        result.parts.some((part) => part.type === "tool" && part.tool === "finish" && part.state.status === "completed"),
      ).toBe(true)
      const inputs = yield* llm.inputs
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
      expect(compactionParts).toHaveLength(1)
      expect(summaryRequests(inputs)).toHaveLength(1)
      // The triggering caller is omitted from the summary input and replayed
      // into work; the seed turn is summarized, not replayed.
      const summaryBody = JSON.stringify(summaryRequests(inputs).at(-1))
      expect(summaryBody).toContain("setup question")
      expect(summaryBody).not.toContain("do the work")
      const replayed = stored.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === "do the work"),
      )
      expect(replayed).toHaveLength(2)
      const seeds = stored.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === "setup question"),
      )
      expect(seeds).toHaveLength(1)
      expect(yield* llm.misses).toEqual([])
    }),
  30_000,
)

it.instance("review: exhausted first projection compacts once and persists the provider error", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* writeConfig(directory, llm.url)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const events = yield* EventV2Bridge.Service
    const chat = yield* sessions.create({ title: "exhausted projection" })
    const errors: Array<NonNullable<SessionV1.Assistant["error"]>> = []
    const reports: Array<{ outcome: string; tokens?: number; limit?: number }> = []
    const off = yield* events.listen((event) => {
      if (event.type === Session.Event.Error.type) {
        const data = event.data as typeof Session.Event.Error.data.Type
        if (data.sessionID === chat.id && data.error) errors.push(data.error)
        return Effect.void
      }
      if (event.type === SessionEvent.Context.Prepared.type) {
        const data = event.data as (typeof SessionEvent.Context.Prepared.Type)["data"] & { sessionID: string }
        if (data.sessionID === chat.id) reports.push({ outcome: data.outcome, tokens: data.tokens, limit: data.limit })
      }
      return Effect.void
    })
    yield* Effect.addFinalizer(() => off)
    // Protected user text alone exceeds the usable limit: the very first
    // projection is exhausted, so the replay compaction fires before any
    // generation. The re-dispatched request is still oversized and rejected.
    yield* llm.pushMatch(({ body }) => summaryRequests([body]).length > 0, reply().text("A concise summary").stop())
    yield* llm.push(
      httpError(400, {
        error: { message: "maximum context length exceeded", type: "invalid_request_error", code: "context_length_exceeded" },
      }),
    )
    const result = yield* awaitWithTimeout(
      prompt.prompt({
        sessionID: chat.id,
        agent: "work",
        model,
        parts: [{ type: "text", text: Array.from({ length: 20_000 }, (_, i) => "w" + i).join(" ") }],
      }),
      "caller did not settle",
      "15 seconds",
    )
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("error")
      expect(result.info.error?.name).toBe("ContextOverflowError")
    }
    const inputs = yield* llm.inputs
    const seq = inputs.map((body) => (summaryRequests([body]).length ? "SUMMARY" : "WORK"))
    // SUMMARY before any WORK is the structural proof that the exhausted
    // escalation (prompt.ts) fired pre-dispatch: it is the only trigger that
    // compacts before a generation. The pre-summary estimate is not published
    // by design; the redispatch report necessarily shows the reduced view
    // (the compacted parent text leaves the projection), so it reads untouched.
    expect(seq).toEqual(["SUMMARY", "WORK"])
    expect(reports.length).toBeGreaterThanOrEqual(1)
    const stored = yield* sessions.messages({ sessionID: chat.id })
    const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
    expect(compactionParts).toHaveLength(1)
    // One published error, and the persisted payload is the same typed error.
    expect(errors.map((x) => x.name)).toEqual(["ContextOverflowError"])
    if (result.info.role === "assistant") expect(result.info.error).toEqual(errors[0])
    expect(yield* llm.misses).toEqual([])
  }),
  30_000,
)
