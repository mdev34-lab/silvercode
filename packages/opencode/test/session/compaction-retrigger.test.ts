import { expect } from "bun:test"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Effect, Fiber, Layer, Schema } from "effect"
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
import { ProviderTest } from "../fake/provider"
import { TestConfig } from "../fixture/config"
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
      // Main generation: finishes normally but reports usage above the usable
      // limit (12_000 context - 1_000 output reserve = 11_000 usable).
      yield* llm.push(reply().text("working on it").usage({ input: 11_500, output: 100 }).stop())
      // Compaction summary request.
      yield* llm.pushMatch(
        ({ body }) => JSON.stringify(body).includes("Create a new anchored summary"),
        reply().text("A concise summary of the work so far").stop(),
      )
      // Post-compaction generation comes back under the limit.
      yield* llm.push(reply().text("final answer").stop())
      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "work",
          model,
          parts: [{ type: "text", text: "do the work" }],
        })
        .pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(3), "overflow did not compact and resume", "15 seconds")
      yield* Effect.sleep("2 seconds")
      const inputs = yield* llm.inputs
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
      expect(summaryRequests(inputs)).toHaveLength(1)
      expect(compactionParts).toHaveLength(1)
      yield* Fiber.interrupt(fiber)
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
      // Every generation reports overflow usage. Before the per-lineage bound
      // each one scheduled another compaction pass (observed: 11 passes in 12s).
      yield* llm.pushMatchRepeat(
        ({ body }) => {
          const serialized = JSON.stringify(body)
          return serialized.includes("Create a new anchored summary") || serialized.includes("<prior-summary>")
        },
        reply().text("A concise summary").stop().item(),
        20,
      )
      yield* llm.pushMatchRepeat(
        ({ body }) => {
          const serialized = JSON.stringify(body)
          return !serialized.includes("Create a new anchored summary") && !serialized.includes("<prior-summary>")
        },
        reply().text("working").usage({ input: 11_500, output: 100 }).stop().item(),
        20,
      )
      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "work",
          model,
          parts: [{ type: "text", text: "do the work" }],
        })
        .pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(3), "overflow did not compact and resume", "15 seconds")
      yield* Effect.sleep("3 seconds")
      const inputs = yield* llm.inputs
      const stored = yield* sessions.messages({ sessionID: chat.id })
      const compactionParts = stored.flatMap((message) => message.parts.filter((part) => part.type === "compaction"))
      const overflowed = stored.filter(
        (message) =>
          message.info.role === "assistant" && message.info.error?.name === SessionV1.ContextOverflowError.name,
      )
      // One compaction for the lineage; later generations that the provider
      // still answers keep working without compacting the same history again
      // or failing the turn.
      expect(summaryRequests(inputs)).toHaveLength(1)
      expect(compactionParts).toHaveLength(1)
      expect(overflowed).toHaveLength(0)
      yield* Fiber.interrupt(fiber)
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
  }),
  18_000,
)
