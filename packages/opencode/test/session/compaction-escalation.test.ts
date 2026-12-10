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
import { TestLLMServer, reply } from "../lib/llm-server"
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

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}
const blankProvider = ProviderTest.fake({
  model: ProviderTest.model({
    id: ref.modelID,
    providerID: ref.providerID,
    limit: { context: 100_000, output: 10_000 },
  }),
})
const blankProcessor = Layer.effect(
  SessionProcessor.Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    return SessionProcessor.Service.of({
      create: Effect.fn("BlankSummaryProcessor.create")((input) =>
        Effect.succeed({
          get message() {
            return input.assistantMessage
          },
          updateToolCall: () => Effect.succeed(undefined),
          completeToolCall: () => Effect.void,
          waitForOtherTools: () => Effect.void,
          process: Effect.fn("BlankSummaryProcessor.process")(() =>
            Effect.gen(function* () {
              const now = Date.now()
              input.assistantMessage.finish = "stop"
              input.assistantMessage.time.completed = now
              yield* sessions.updateMessage(input.assistantMessage)
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: input.assistantMessage.id,
                sessionID: input.sessionID,
                type: "text",
                text: "   ",
                time: { start: now, end: now },
              })
              return "continue" as const
            }),
          ),
        }),
      ),
    })
  }),
)
const blankProcessorNode = LayerNode.make({
  service: SessionProcessor.Service,
  layer: blankProcessor,
  deps: [Session.node],
})
const compactionNode = LayerNode.group([
  SessionCompaction.node,
  Session.node,
  SessionProjector.node,
  Database.node,
  EventV2Bridge.node,
  CrossSpawnSpawner.node,
])
const blankConfig = TestConfig.layer({
  get: () =>
    Effect.succeed({
      ...(Schema.decodeUnknownSync(ConfigV1.Info)({}) as ConfigV1.Info),
      compaction: { auto: true, preserve_recent_tokens: 2_000 },
    }),
})
const blankTest = testEffect(
  AppNodeBuilder.build(compactionNode, [
    [ProviderSvc.node, blankProvider.layer],
    [SessionProcessor.node, blankProcessorNode],
    [SessionSummary.node, summary],
    [Config.node, blankConfig],
    [RuntimeFlags.node, runtimeFlags],
  ]),
)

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

blankTest.instance("keeps blank automatic summaries out of compaction history and reports overflow honestly", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const compaction = yield* SessionCompaction.Service
    const events = yield* EventV2Bridge.Service
    const seen: string[] = []
    const unsubscribe = yield* events.listen((event) => Effect.sync(() => seen.push(event.type)))
    yield* Effect.addFinalizer(() => unsubscribe)
    const chat = yield* sessions.create({ title: "blank automatic summary" })
    const original = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID: chat.id,
      agent: "work",
      model: ref,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: original.id,
      sessionID: chat.id,
      type: "text",
      text: "original protected request",
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: original.id,
      sessionID: chat.id,
      type: "file",
      mime: "image/png",
      filename: "original.png",
      url: "file:///original.png",
    })
    const task = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID: chat.id,
      agent: "work",
      model: ref,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: task.id,
      sessionID: chat.id,
      type: "compaction",
      auto: true,
      overflow: true,
    })
    const result = yield* compaction.process({
      parentID: task.id,
      messages: yield* sessions.messages({ sessionID: chat.id }),
      sessionID: chat.id,
      auto: true,
      overflow: true,
      promptID: original.id,
    })
    const stored = yield* sessions.messages({ sessionID: chat.id })
    const summaryMessage = stored.find(
      (message) => message.info.role === "assistant" && message.info.parentID === task.id,
    )
    expect(result).toBe("continue")
    expect(summaryMessage?.info.role === "assistant" ? summaryMessage.info.summary : undefined).toBe(false)
    const filtered = yield* MessageV2.filterCompactedEffect(chat.id)
    const visibleOriginal = filtered.find((message) => message.info.id === original.id)
    expect(
      visibleOriginal?.parts.some((part) => part.type === "text" && part.text === "original protected request"),
    ).toBe(true)
    expect(visibleOriginal?.parts.some((part) => part.type === "file" && part.filename === "original.png")).toBe(true)
    const continuation = stored
      .flatMap((message) => message.parts)
      .find((part) => part.type === "text" && part.metadata?.compaction_continue === true)
    expect(continuation?.type === "text" ? continuation.text : "").toContain("did not produce a usable summary")
    expect(continuation?.type === "text" ? continuation.text : "").toContain("not replayed")
    expect(continuation?.type === "text" ? continuation.text : "").not.toContain("attachments were removed")
    expect(seen).not.toContain(SessionCompaction.Event.Compacted.type)
  }),
)

it.instance("does not publish Compacted for a blank summary on the v1 prompt path", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* Effect.promise(() =>
      Bun.write(
        `${directory}/opencode.json`,
        JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config(llm.url) }),
      ),
    )
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const compaction = yield* SessionCompaction.Service
    const events = yield* EventV2Bridge.Service
    const seen: string[] = []
    const unsubscribe = yield* events.listen((event) => Effect.sync(() => seen.push(event.type)))
    yield* Effect.addFinalizer(() => unsubscribe)
    const chat = yield* sessions.create({ title: "blank summary prompt path" })
    const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "work",
      model,
      noReply: true,
      parts: [{ type: "text", text: "original protected prompt" }],
    })
    yield* llm.pushMatch(
      ({ body }) => JSON.stringify(body).includes("Create a new anchored summary"),
      reply().text("   ").stop(),
    )
    yield* llm.hang
    yield* compaction.create({ sessionID: chat.id, agent: "work", model, auto: true })

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(2), "blank compaction did not proceed to the real prompt dispatch", "10 seconds")
    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    expect(JSON.stringify(inputs[1])).toContain("original protected prompt")
    expect(seen).not.toContain(SessionCompaction.Event.Compacted.type)
    yield* Fiber.interrupt(fiber)
  }),
)

it.instance(
  "escalates exhausted protected history once before dispatch in the v1 prompt loop",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const llm = yield* TestLLMServer
      yield* Effect.promise(() =>
        Bun.write(
          `${directory}/opencode.json`,
          JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config(llm.url) }),
        ),
      )
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const reports: (typeof SessionEvent.Context.Prepared.Type)["data"][] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Context.Prepared.type) reports.push(event.data as (typeof reports)[number])
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const chat = yield* sessions.create({ title: "exhausted escalation" })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "work",
        model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
        noReply: true,
        parts: [{ type: "text", text: "prior task context" }],
      })
      const protectedText = `PROTECTED-${"x".repeat(60_000)}`

      yield* llm.pushMatch(
        ({ body }) => JSON.stringify(body).includes("Create a new anchored summary"),
        reply().text("A concise summary").stop(),
      )
      yield* llm.hang

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "work",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
          parts: [{ type: "text", text: protectedText }],
        })
        .pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(2), "exhausted context did not compact then dispatch", "10 seconds")
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(2)
      expect(JSON.stringify(inputs[0])).toContain("Create a new anchored summary")
      expect(JSON.stringify(inputs[1])).toContain("PROTECTED-")
      expect(yield* llm.misses).toEqual([])
      expect(
        reports.some(
          (report) => report.outcome === "exhausted" && report.limit !== undefined && report.tokens > report.limit,
        ),
      ).toBe(true)
      yield* Fiber.interrupt(fiber)
    }),
  30_000,
)
