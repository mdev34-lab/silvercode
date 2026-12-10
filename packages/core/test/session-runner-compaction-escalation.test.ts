import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect } from "bun:test"
import {
  LLMClient,
  LLMEvent,
  Model,
  type LLMClientShape,
  type LLMRequest,
} from "@opencode-ai/llm"
import * as OpenAIChat from "@opencode-ai/llm/protocols/openai-chat"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PluginInternal } from "@opencode-ai/core/plugin/internal"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { QuestionV2 } from "@opencode-ai/core/question"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionRunCoordinator } from "@opencode-ai/core/session/run-coordinator"
import { SessionRunner } from "@opencode-ai/core/session/runner"
import * as SessionRunnerLLM from "@opencode-ai/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode-ai/core/session/runner/model"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ApplicationTools } from "@opencode-ai/core/tool/application-tools"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Config } from "@opencode-ai/core/config"
import { ConfigCompaction } from "@opencode-ai/core/config/compaction"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SystemContext } from "@opencode-ai/core/system-context"
import { SystemContextRegistry } from "@opencode-ai/core/system-context/registry"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { ReferenceGuidance } from "@opencode-ai/core/reference/guidance"
import { Location } from "@opencode-ai/core/location"
import { Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"

const projectDir = mkdtempSync(path.join(tmpdir(), "silvercode-test-project-"))

const requests: LLMRequest[] = []
let response: LLMEvent[] = []
let responses: LLMEvent[][] | undefined
const client = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    stream: ((request: LLMRequest) => {
      requests.push(request)
      const events = Stream.fromIterable(responses === undefined ? response : (responses.shift() ?? []))
      return events
    }) as unknown as LLMClientShape["stream"],
    generate: () => Effect.die("unused"),
  }),
)
const model = Model.make({ id: "fake-model", provider: "fake", route: OpenAIChat.route })
// Context 20_000 with a 12_000 output reserve: reduction limit (usable window) and the inherited
// compaction gate both sit at 8_000 tokens, so a request that only crosses the limit through
// canonical measurement reaches the new exhausted escalation without tripping the old size gate.
const exhaustedModel = Model.make({
  id: "exhausted",
  provider: "fake",
  route: OpenAIChat.route.with({ limits: { context: 20_000, output: 12_000 } }),
})
const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: () => Effect.die("unused"),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)
const pluginInternal = Layer.succeed(PluginInternal.Service, PluginInternal.Service.of({ ready: Effect.void }))
let currentModel = model
const models = SessionRunnerModel.layerWith(() => Effect.succeed(currentModel))
const systemContextKey = SystemContext.Key.make("test/context")
const systemContext = Layer.effectDiscard(
  SystemContextRegistry.Service.pipe(
    Effect.flatMap((registry) =>
      registry.register({
        key: systemContextKey,
        load: Effect.succeed(
          SystemContext.make({
            key: systemContextKey,
            codec: Schema.toCodecJson(Schema.String),
            load: Effect.succeed("Initial context"),
            baseline: String,
            update: (_previous, current) => current,
            removed: () => "System context source removed: test/context",
          }),
        ),
      }),
    ),
  ),
).pipe(Layer.provideMerge(AppNodeBuilder.build(SystemContextRegistry.node)))
const skillGuidance = Layer.mock(SkillGuidance.Service, { load: () => Effect.succeed(SystemContext.empty) })
const referenceGuidance = Layer.mock(ReferenceGuidance.Service, { load: () => Effect.succeed(SystemContext.empty) })
const config = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () =>
      Effect.succeed([
        new Config.Document({
          type: "document",
          info: new Config.Info({
            compaction: new ConfigCompaction.Info({
              buffer: 3_000,
              keep: new ConfigCompaction.Keep({ tokens: 1_000 }),
            }),
          }),
        }),
      ]),
  }),
)
const runnerLayer = AppNodeBuilder.build(SessionRunnerLLM.node, [
  [Snapshot.node, Snapshot.noopLayer],
  [LayerNodePlatform.llmClient, client],
  [SessionRunnerModel.node, models],
  [SystemContextRegistry.node, systemContext],
  [Location.node, Location.boundNode({ directory: AbsolutePath.make(projectDir) })],
  [SkillGuidance.node, skillGuidance],
  [ReferenceGuidance.node, referenceGuidance],
  [PermissionV2.node, permission],
  [PluginInternal.node, pluginInternal],
  [Config.node, config],
])
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const sessionRunner = yield* SessionRunner.Service
    const coordinator = yield* SessionRunCoordinator.make<SessionV2.ID, SessionRunner.RunError>({
      drain: (sessionID, force) => sessionRunner.run({ sessionID, force }),
    })
    return SessionExecution.Service.of({
      active: coordinator.active,
      resume: coordinator.run,
      wake: coordinator.wake,
      interrupt: coordinator.interrupt,
      stopIfIdle: coordinator.stopIfIdle,
    })
  }),
).pipe(Layer.provide(runnerLayer))
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      QuestionV2.node,
      SessionProjector.node,
      SessionStore.node,
      ApplicationTools.node,
      AgentV2.node,
      ToolRegistry.node,
      ToolRegistry.toolsNode,
      SessionRunnerModel.node,
      SystemContextRegistry.node,
      SkillGuidance.node,
      ReferenceGuidance.node,
      Config.node,
      Snapshot.node,
      SessionRunnerLLM.node,
      SessionExecution.node,
      SessionV2.node,
    ]),
    [
      [LayerNodePlatform.llmClient, client],
      [PermissionV2.node, permission],
      [PluginInternal.node, pluginInternal],
      [SessionRunnerModel.node, models],
      [SystemContextRegistry.node, systemContext],
      [Location.node, Location.boundNode({ directory: AbsolutePath.make(projectDir) })],
      [SkillGuidance.node, skillGuidance],
      [ReferenceGuidance.node, referenceGuidance],
      [Snapshot.node, Snapshot.noopLayer],
      [SessionExecution.node, execution],
      [Config.node, config],
    ],
  ),
)
const sessionID = SessionV2.ID.make("ses_runner_exhausted")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  response = []
  currentModel = model
  responses = undefined
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make(projectDir), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: sessionID,
      directory: projectDir,
      title: "test",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const textEvents = (id: string, chunks: readonly string[]): LLMEvent[] => [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id }),
  ...chunks.map((text) => LLMEvent.textDelta({ id, text })),
  LLMEvent.textEnd({ id }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]

const messageTexts = (request: LLMRequest, role: "user" | "system") =>
  request.messages.flatMap((message) =>
    message.role === role ? message.content.flatMap((content) => (content.type === "text" ? [content.text] : [])) : [],
  )
const userTexts = (request: LLMRequest) => messageTexts(request, "user")

const reportCollector = (events: EventV2.Interface) => {
  const reports: (typeof SessionEvent.Context.Prepared.Type)["data"][] = []
  return events
    .listen((event) =>
      Effect.sync(() => {
        if (event.type === SessionEvent.Context.Prepared.type) reports.push(event.data as (typeof reports)[number])
      }),
    )
    .pipe(Effect.as(reports))
}

describe("session runner exhausted-only compaction escalation", () => {
  it.effect("escalates to durable compaction when reduction exhausts below the inherited compaction gate", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const reports = yield* reportCollector(events)

      // Protected recent history with no tool parts: reduction has nothing it may drop. The
      // canonical session-message measure crosses the usable window while the provider-shaped
      // estimate stays under the inherited compaction gate, so only the exhausted escalation
      // can compact here.
      for (const tag of ["one", "two", "three"]) {
        response = textEvents(`text-earlier-${tag}`, ["A".repeat(4_400)])
        yield* session.prompt({
          sessionID,
          prompt: Prompt.make({ text: "Q".repeat(4_400) }),
          resume: false,
        })
        yield* session.resume(sessionID)
      }

      currentModel = exhaustedModel
      requests.length = 0
      responses = [
        textEvents("text-summary", ["## Objective\n- Preserve the task"]),
        textEvents("text-final", ["Continued"]),
      ]
      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "P".repeat(4_400) }),
        resume: false,
      })
      yield* session.resume(sessionID)

      // The escalated (exhausted) request is never sent, so it publishes no Prepared report; the
      // post-compaction continuation reports its own small request instead.
      expect(
        reports.filter((report) => report.limit !== undefined).map((report) => report.outcome),
        `reports: ${JSON.stringify(reports)}`,
      ).toEqual(["untouched"])

      // Two calls: the durable summary, then the continuation carrying it.
      expect(requests, `requests: ${requests.length}`).toHaveLength(2)
      expect(userTexts(requests.at(-1)!)[0]).toContain("<summary>\n## Objective\n- Preserve the task")

      const context = yield* session.context(sessionID)
      expect(context[0]).toMatchObject({ type: "compaction", summary: "## Objective\n- Preserve the task" })
    }),
  )
})
