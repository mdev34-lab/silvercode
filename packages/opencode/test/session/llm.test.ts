import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { ProjectV2 } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { FreeModePreference } from "@opencode-ai/core/session/free-mode-preference"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import path from "path"
import { streamText, tool, type ModelMessage } from "ai"
import { Cause, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { InstanceRef } from "../../src/effect/instance-ref"
import { HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import z from "zod"
import { LLM } from "../../src/session/llm"
import { LLMClient, RequestExecutor } from "@opencode-ai/llm/route"
import { LLMEvent } from "@opencode-ai/llm"
import { Provider } from "@/provider/provider"
import { FreeModeRuntime } from "@/provider/free-mode-runtime"
import { FreeMode } from "@/provider/free-mode"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { ProviderTransform } from "@/provider/transform"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { OpenCodeZen } from "@/provider/opencode-zen"

import { testEffect } from "../lib/effect"
import type { Agent } from "../../src/agent/agent"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionID, MessageID } from "../../src/session/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Permission } from "@/permission"
import { LLMAISDK } from "@/session/llm/ai-sdk"
import { GenerationLimit } from "@/session/llm/generation-limit"
import { RepetitionGuard } from "@/session/llm/repetition-guard"
import { SessionRetry } from "@/session/retry"
import { Session as SessionNs } from "@/session/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"

type ConfigModel = NonNullable<NonNullable<ConfigV1.Info["provider"]>[string]["models"]>[string]

const openAIConfig = (model: ModelsDev.Provider["models"][string], baseURL: string): Partial<ConfigV1.Info> => {
  const { experimental: _experimental, ...configModel } = model
  return {
    enabled_providers: ["openai"],
    provider: {
      openai: {
        name: "OpenAI",
        env: ["OPENAI_API_KEY"],
        npm: "@ai-sdk/openai",
        api: "https://api.openai.com/v1",
        models: {
          [model.id]: JSON.parse(JSON.stringify(configModel)) as ConfigModel,
        },
        options: {
          apiKey: "test-openai-key",
          baseURL,
        },
      },
    },
  }
}

const it = testEffect(AppNodeBuilder.build(LayerNode.group([LLM.node, Provider.node, Database.node, Config.node])))

// LLM.stream returns a Stream, not an Effect, so we can't use the serviceUse proxy.
const drain = (input: LLM.StreamInput) => LLM.Service.use((svc) => svc.stream(input).pipe(Stream.runDrain))

// drainWith builds an isolated runtime so custom replacements fully own LLM and
// its transitive deps.
const drainWith = (layer: Layer.Layer<LLM.Service>, input: LLM.StreamInput) =>
  Effect.gen(function* () {
    const ctx = yield* InstanceRef
    if (!ctx) return yield* Effect.die("InstanceRef not provided")
    return yield* Effect.promise(() =>
      Effect.runPromise(
        LLM.Service.use((svc) => svc.stream(input).pipe(Stream.runDrain)).pipe(
          Effect.provide(layer),
          Effect.provideService(InstanceRef, ctx),
        ),
      ),
    )
  })

function llmLayerWithExecutor(
  options: {
    executor?: Layer.Layer<RequestExecutor.Service>
    flags?: Partial<RuntimeFlags.Info>
  } = {},
) {
  return AppNodeBuilder.build(LLM.node, [
    [RuntimeFlags.node, RuntimeFlags.layer(options.flags)],
    ...(options.executor ? ([[LayerNodePlatform.requestExecutor, options.executor]] as const) : []),
  ])
}

describe("session.llm.hasToolCalls", () => {
  test("returns false for empty messages array", () => {
    expect(LLM.hasToolCalls([])).toBe(false)
  })

  test("returns false for messages with only text content", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Hi there" }],
      },
    ]
    expect(LLM.hasToolCalls(messages)).toBe(false)
  })

  test("returns true when messages contain tool-call", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Run a command" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-123",
            toolName: "bash",
          },
        ],
      },
    ] as ModelMessage[]
    expect(LLM.hasToolCalls(messages)).toBe(true)
  })

  test("returns true when messages contain tool-result", () => {
    const messages = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-123",
            toolName: "bash",
          },
        ],
      },
    ] as ModelMessage[]
    expect(LLM.hasToolCalls(messages)).toBe(true)
  })

  test("returns false for messages with string content", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: "Hello world",
      },
      {
        role: "assistant",
        content: "Hi there",
      },
    ]
    expect(LLM.hasToolCalls(messages)).toBe(false)
  })

  test("returns true when tool-call is mixed with text content", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me run that command" },
          {
            type: "tool-call",
            toolCallId: "call-456",
            toolName: "read",
          },
        ],
      },
    ] as ModelMessage[]
    expect(LLM.hasToolCalls(messages)).toBe(true)
  })
})

describe("session.llm.ai-sdk adapter", () => {
  type AISDKAdapterEvent = Parameters<typeof LLMAISDK.toLLMEvents>[1]

  const adapt = (events: ReadonlyArray<AISDKAdapterEvent>) => {
    const state = LLMAISDK.adapterState()
    return Effect.runPromise(
      Effect.forEach(events, (event) => LLMAISDK.toLLMEvents(state, event)).pipe(Effect.map((items) => items.flat())),
    )
  }
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- tests defensive adapter branches outside AI SDK's current typed surface
  const uncheckedAdapterEvent = (input: unknown) => input as AISDKAdapterEvent

  test("maps AI SDK stream chunks without losing session-visible fields", async () => {
    const metadata = { openai: { itemID: "item-1" } }
    const events = await adapt([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "text-1", providerMetadata: metadata },
      { type: "text-delta", id: "text-1", text: "Hel", providerMetadata: { openai: { delta: 1 } } },
      { type: "text-delta", id: "text-1", text: "lo", providerMetadata: { openai: { delta: 2 } } },
      { type: "text-end", id: "text-1", providerMetadata: { openai: { done: true } } },
      { type: "reasoning-start", id: "reasoning-1", providerMetadata: metadata },
      { type: "reasoning-delta", id: "reasoning-1", text: "Think", providerMetadata: { openai: { delta: 3 } } },
      { type: "reasoning-end", id: "reasoning-1", providerMetadata: { openai: { done: true } } },
      { type: "tool-input-start", id: "call-1", toolName: "lookup", providerMetadata: metadata },
      { type: "tool-input-delta", id: "call-1", delta: '{"query":' },
      { type: "tool-input-delta", id: "call-1", delta: '"weather"}' },
      { type: "tool-input-end", id: "call-1", providerMetadata: { openai: { inputDone: true } } },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "lookup",
        input: { query: "weather" },
        providerExecuted: true,
        providerMetadata: { openai: { called: true } },
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "lookup",
        input: { query: "weather" },
        output: { title: "Lookup", output: "sunny", metadata: { ok: true } },
        providerExecuted: true,
        providerMetadata: { openai: { result: true } },
      },
      {
        type: "finish-step",
        response: { id: "response-1", timestamp: new Date(0), modelId: "gpt-test" },
        finishReason: "other",
        rawFinishReason: "other",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { noCacheTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 },
          outputTokenDetails: { textTokens: 4, reasoningTokens: 1 },
        },
        providerMetadata: { openai: { step: true } },
      },
      {
        type: "finish",
        finishReason: "other",
        rawFinishReason: "other",
        totalUsage: {
          inputTokens: 11,
          outputTokens: 6,
          totalTokens: 17,
          cachedInputTokens: 4,
          reasoningTokens: 2,
          inputTokenDetails: { noCacheTokens: 7, cacheReadTokens: 4, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: 4, reasoningTokens: 2 },
        },
      },
    ])

    expect(events).toMatchObject([
      { type: "step-start", index: 0 },
      { type: "text-start", id: "text-1", providerMetadata: metadata },
      { type: "text-delta", id: "text-1", text: "Hel", providerMetadata: { openai: { delta: 1 } } },
      { type: "text-delta", id: "text-1", text: "lo", providerMetadata: { openai: { delta: 2 } } },
      { type: "text-end", id: "text-1", providerMetadata: { openai: { done: true } } },
      { type: "reasoning-start", id: "reasoning-1", providerMetadata: metadata },
      { type: "reasoning-delta", id: "reasoning-1", text: "Think", providerMetadata: { openai: { delta: 3 } } },
      { type: "reasoning-end", id: "reasoning-1", providerMetadata: { openai: { done: true } } },
      { type: "tool-input-start", id: "call-1", name: "lookup", providerMetadata: metadata },
      { type: "tool-input-delta", id: "call-1", name: "lookup", text: '{"query":' },
      { type: "tool-input-delta", id: "call-1", name: "lookup", text: '"weather"}' },
      { type: "tool-input-end", id: "call-1", name: "lookup", providerMetadata: { openai: { inputDone: true } } },
      {
        type: "tool-call",
        id: "call-1",
        name: "lookup",
        input: { query: "weather" },
        providerExecuted: true,
        providerMetadata: { openai: { called: true } },
      },
      {
        type: "tool-result",
        id: "call-1",
        name: "lookup",
        result: { type: "json", value: { title: "Lookup", output: "sunny", metadata: { ok: true } } },
        providerExecuted: true,
        providerMetadata: { openai: { result: true } },
      },
      {
        type: "step-finish",
        index: 0,
        reason: "unknown",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          reasoningTokens: 1,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
        },
        providerMetadata: { openai: { step: true } },
      },
      {
        type: "finish",
        reason: "unknown",
        usage: {
          inputTokens: 11,
          outputTokens: 6,
          totalTokens: 17,
          reasoningTokens: 2,
          cacheReadInputTokens: 4,
        },
      },
    ])
  })

  test("creates stable block ids when AI SDK omits them", async () => {
    const events = await adapt([
      uncheckedAdapterEvent({ type: "text-delta", text: "implicit text" }),
      uncheckedAdapterEvent({ type: "text-end" }),
      uncheckedAdapterEvent({ type: "reasoning-delta", text: "implicit reasoning" }),
      uncheckedAdapterEvent({ type: "reasoning-end" }),
    ])

    expect(events).toMatchObject([
      { type: "text-delta", id: "text-0", text: "implicit text" },
      { type: "text-end", id: "text-0" },
      { type: "reasoning-delta", id: "reasoning-0", text: "implicit reasoning" },
      { type: "reasoning-end", id: "reasoning-0" },
    ])
  })

  test("explicitly ignores non-session-visible AI SDK chunks", async () => {
    expect(
      await adapt([
        uncheckedAdapterEvent({ type: "abort" }),
        uncheckedAdapterEvent({ type: "source" }),
        uncheckedAdapterEvent({ type: "file" }),
        uncheckedAdapterEvent({ type: "raw" }),
        uncheckedAdapterEvent({ type: "tool-output-denied" }),
        uncheckedAdapterEvent({ type: "tool-approval-request" }),
      ]),
    ).toEqual([])
  })

  test("preserves tool-error cause", async () => {
    const error = new PermissionV1.RejectedError()
    const events = await Effect.runPromise(
      LLMAISDK.toLLMEvents(LLMAISDK.adapterState(), {
        type: "tool-error",
        toolCallId: "call_123",
        toolName: "bash",
        input: {},
        error,
      }),
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "tool-error",
      id: "call_123",
      name: "bash",
      message: error.message,
      error,
    })
  })

  test("emits undefined usage when every AI SDK usage field is missing", async () => {
    // If every numeric field is undefined the translator should signal "no usage info"
    // by emitting undefined, not by polluting the event with usage: {}. Downstream cost
    // telemetry distinguishes "missing" from "zero," so emitting an empty object causes
    // false positives ("usage was tracked, just empty") instead of correct nulls.
    const events = await adapt([
      {
        type: "finish-step",
        response: { id: "response-1", timestamp: new Date(0), modelId: "gpt-test" },
        finishReason: "stop",
        rawFinishReason: "stop",
        providerMetadata: undefined,
        usage: {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined,
          reasoningTokens: undefined,
          cachedInputTokens: undefined,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        },
      },
    ])

    expect(events).toHaveLength(1)
    const stepFinish = events[0]
    if (stepFinish.type !== "step-finish") throw new Error("expected step-finish")
    expect(stepFinish.usage).toBeUndefined()
  })

  test("reuses adapter state cleanly across streams once finish has fired", async () => {
    // adapterState() is meant to be per-stream, but the only thing finish currently clears
    // is toolNames — step, text counters, and the current text/reasoning IDs all leak
    // forward. A caller that reuses a state across two streams sees text-1/reasoning-1/
    // step index 1 on the second stream's first events. The test pins the intended
    // contract: after finish, the same state can be reused and starts fresh.
    const state = LLMAISDK.adapterState()
    const run = (events: ReadonlyArray<AISDKAdapterEvent>) =>
      Effect.runPromise(
        Effect.forEach(events, (event) => LLMAISDK.toLLMEvents(state, event)).pipe(Effect.map((items) => items.flat())),
      )

    await run([
      { type: "start-step", request: {}, warnings: [] },
      uncheckedAdapterEvent({ type: "text-delta", text: "first" }),
      uncheckedAdapterEvent({ type: "text-end" }),
      uncheckedAdapterEvent({ type: "reasoning-delta", text: "first reasoning" }),
      uncheckedAdapterEvent({ type: "reasoning-end" }),
      {
        type: "finish-step",
        response: { id: "r1", timestamp: new Date(0), modelId: "gpt-test" },
        finishReason: "stop",
        rawFinishReason: "stop",
        providerMetadata: undefined,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        },
      },
      {
        type: "finish",
        finishReason: "stop",
        rawFinishReason: "stop",
        totalUsage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        },
      },
    ])

    const secondStream = await run([
      { type: "start-step", request: {}, warnings: [] },
      uncheckedAdapterEvent({ type: "text-delta", text: "second" }),
      uncheckedAdapterEvent({ type: "text-end" }),
      uncheckedAdapterEvent({ type: "reasoning-delta", text: "second reasoning" }),
      uncheckedAdapterEvent({ type: "reasoning-end" }),
    ])

    expect(secondStream).toMatchObject([
      { type: "step-start", index: 0 },
      { type: "text-delta", id: "text-0", text: "second" },
      { type: "text-end", id: "text-0" },
      { type: "reasoning-delta", id: "reasoning-0", text: "second reasoning" },
      { type: "reasoning-end", id: "reasoning-0" },
    ])
  })

  // Anthropic emits cache write counts in providerMetadata.anthropic.cacheCreationInputTokens
  // rather than usage.inputTokenDetails.cacheWriteTokens. Session.getUsage falls back to the
  // metadata path — but only if the adapter preserves providerMetadata on step-finish.
  test("preserves providerMetadata on step-finish so Anthropic cache writes survive getUsage", async () => {
    const events = await adapt([
      {
        type: "finish-step",
        response: { id: "msg_test", timestamp: new Date(0), modelId: "claude-3-5-sonnet" },
        finishReason: "stop",
        rawFinishReason: "stop",
        // Anthropic's AI SDK shape: cacheWriteTokens is NOT in usage, it arrives via providerMetadata.
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          inputTokenDetails: { noCacheTokens: 800, cacheReadTokens: 200, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: 500, reasoningTokens: undefined },
        },
        providerMetadata: { anthropic: { cacheCreationInputTokens: 300 } },
      },
    ])

    expect(events).toHaveLength(1)
    const stepFinish = events[0]
    if (stepFinish.type !== "step-finish") throw new Error("expected step-finish")
    expect(stepFinish.providerMetadata).toEqual({ anthropic: { cacheCreationInputTokens: 300 } })
    expect(stepFinish.usage?.cacheWriteInputTokens).toBeUndefined()
    expect(stepFinish.usage?.cacheReadInputTokens).toBe(200)

    // End-to-end: with the metadata preserved, getUsage extracts cache.write from the fallback path.
    const result = SessionNs.getUsage({
      model: {
        id: "claude-3-5-sonnet",
        providerID: "anthropic",
        name: "Claude",
        limit: { context: 200_000, output: 8_000 },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        capabilities: {
          toolcall: true,
          attachment: false,
          reasoning: false,
          temperature: true,
          input: { text: true, image: false, audio: false, video: false },
          output: { text: true, image: false, audio: false, video: false },
        },
        api: { npm: "@ai-sdk/anthropic" },
        options: {},
      } as never,
      usage: stepFinish.usage!,
      metadata: stepFinish.providerMetadata,
    })
    expect(result.tokens.cache.write).toBe(300)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("captures Copilot billed usage from raw Anthropic message deltas per step", async () => {
    const events = await adapt([
      uncheckedAdapterEvent({
        type: "raw",
        rawValue: {
          type: "message_delta",
          copilot_usage: { total_nano_aiu: 4_473_525_000 },
        },
      }),
      {
        type: "finish-step",
        response: { id: "msg_test", timestamp: new Date(0), modelId: "claude-sonnet-4.6" },
        finishReason: "stop",
        rawFinishReason: "end_turn",
        usage: {
          inputTokens: 11_774,
          outputTokens: 39,
          totalTokens: 11_813,
          inputTokenDetails: { noCacheTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 11_771 },
          outputTokenDetails: { textTokens: 39, reasoningTokens: undefined },
        },
        providerMetadata: { anthropic: { cacheCreationInputTokens: 11_771 } },
      },
      {
        type: "finish-step",
        response: { id: "msg_follow_up", timestamp: new Date(0), modelId: "claude-sonnet-4.6" },
        finishReason: "stop",
        rawFinishReason: "end_turn",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokenDetails: { textTokens: 1, reasoningTokens: undefined },
        },
        providerMetadata: { anthropic: {} },
      },
    ])

    expect(events[0]).toMatchObject({
      type: "step-finish",
      providerMetadata: {
        anthropic: { cacheCreationInputTokens: 11_771 },
        copilot: { totalNanoAiu: 4_473_525_000 },
      },
    })
    expect(events[1]).toMatchObject({ type: "step-finish", providerMetadata: { anthropic: {} } })
    if (events[1].type !== "step-finish") throw new Error("expected step-finish")
    expect(events[1].providerMetadata?.copilot).toBeUndefined()
  })
})

type Capture = {
  url: URL
  headers: Headers
  body: Record<string, unknown>
}

const state = {
  server: null as ReturnType<typeof Bun.serve> | null,
  queue: [] as Array<{
    path: string
    response: Response | ((req: Request, capture: Capture) => Response)
    resolve: (value: Capture) => void
  }>,
}

function deferred<T>() {
  const result = {} as { promise: Promise<T>; resolve: (value: T) => void }
  result.promise = new Promise((resolve) => {
    result.resolve = resolve
  })
  return result
}

function waitRequest(pathname: string, response: Response) {
  const pending = deferred<Capture>()
  state.queue.push({ path: pathname, response, resolve: pending.resolve })
  return pending.promise
}

function timeout(ms: number) {
  return new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
  })
}

function waitStreamingRequest(pathname: string) {
  const request = deferred<Capture>()
  const requestAborted = deferred<void>()
  const responseCanceled = deferred<void>()
  const encoder = new TextEncoder()

  state.queue.push({
    path: pathname,
    resolve: request.resolve,
    response(req: Request) {
      req.signal.addEventListener("abort", () => requestAborted.resolve(), { once: true })

      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                [
                  `data: ${JSON.stringify({
                    id: "chatcmpl-abort",
                    object: "chat.completion.chunk",
                    choices: [{ delta: { role: "assistant" } }],
                  })}`,
                ].join("\n\n") + "\n\n",
              ),
            )
          },
          cancel() {
            responseCanceled.resolve()
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      )
    },
  })

  return {
    request: request.promise,
    requestAborted: requestAborted.promise,
    responseCanceled: responseCanceled.promise,
  }
}

beforeAll(() => {
  state.server = Bun.serve({
    port: 0,
    async fetch(req) {
      const next = state.queue.shift()
      if (!next) {
        return new Response("unexpected request", { status: 500 })
      }

      const url = new URL(req.url)
      const body = (await req.json()) as Record<string, unknown>
      next.resolve({ url, headers: req.headers, body })

      if (!url.pathname.endsWith(next.path)) {
        return new Response("not found", { status: 404 })
      }

      return typeof next.response === "function"
        ? next.response(req, { url, headers: req.headers, body })
        : next.response
    },
  })
})

beforeEach(() => {
  state.queue.length = 0
})

afterAll(() => {
  void state.server?.stop()
})

function createChatStream(text: string) {
  const payload =
    [
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ delta: { role: "assistant" } }],
      })}`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ delta: { content: text } }],
      })}`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ delta: {}, finish_reason: "stop" }],
      })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n"

  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
}

const MODELS_FIXTURE = JSON.parse(
  await Bun.file(path.join(import.meta.dir, "../tool/fixtures/models-api.json")).text(),
) as Record<string, ModelsDev.Provider>

function loadFixture(providerID: string, modelID: string) {
  const provider = MODELS_FIXTURE[providerID]
  if (!provider) throw new Error(`Missing provider in fixture: ${providerID}`)
  const model = provider.models[modelID]
  if (!model) throw new Error(`Missing model in fixture: ${modelID}`)
  return { provider, model }
}

function configModel(model: ModelsDev.Model) {
  return {
    id: model.id,
    name: model.name,
    family: model.family,
    release_date: model.release_date,
    attachment: model.attachment,
    reasoning: model.reasoning,
    temperature: model.temperature,
    tool_call: model.tool_call,
    interleaved: model.interleaved,
    cost: model.cost ? { ...model.cost, tiers: undefined } : undefined,
    limit: model.limit,
    modalities: model.modalities,
    status: model.status,
    provider: model.provider,
  }
}

function createEventStream(chunks: unknown[], includeDone = false) {
  const lines = chunks.map((chunk) => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}`)
  if (includeDone) {
    lines.push("data: [DONE]")
  }
  const payload = lines.join("\n\n") + "\n\n"
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
}

function createEventResponse(chunks: unknown[], includeDone = false) {
  return new Response(createEventStream(chunks, includeDone), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  })
}

describe("session.llm.stream", () => {
  it.instance(
    "routes real SDK requests using persisted Free Mode ranking, cooldown and the final account policy",
    Effect.gen(function* () {
      const ctx = yield* InstanceRef
      if (!ctx) return yield* Effect.die("Missing test directory")
      const directory = ctx.directory
      const manual = yield* Provider.use.getModel(ProviderV2.ID.openrouter, ModelV2.ID.make("inclusionai/ling-2.6-1t"))
      const glm = "z-ai/glm-5.3:free"
      const flint = "recursive/flint-v1.1:free"
      const sessionID = SessionID.make(`ses_free_mode_${crypto.randomUUID()}`)
      const parentID = MessageID.ascending()
      const projectID = ProjectV2.ID.global
      const agent = { name: "test", mode: "primary", options: {}, permission: [] } satisfies Agent.Info
      const user = {
        id: parentID,
        sessionID,
        time: { created: Date.now() },
        role: "user",
        agent: agent.name,
        model: { providerID: manual.providerID, modelID: manual.id },
      } satisfies SessionV1.User
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: AbsolutePath.make(directory), sandboxes: [] })
        .onConflictDoNothing()
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: projectID,
          directory,
          slug: sessionID,
          title: "Ranking test",
          version: "test",
        })
        .run()
      const now = Date.now()
      const rows = Array.from({ length: 6 }, (_, i) =>
        [glm, flint].map((modelID) => ({
          id: MessageID.ascending(),
          session_id: sessionID,
          time_created: now - (i + 1) * 1000,
          data: {
            role: "assistant" as const,
            time: { created: now - (i + 1) * 1000, completed: now - (i + 1) * 1000 + 100 },
            parentID,
            modelID: ModelV2.ID.make(modelID),
            providerID: ProviderV2.ID.openrouter,
            mode: agent.name,
            agent: agent.name,
            path: { cwd: directory, root: directory },
            cost: 0,
            tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
            finish: "stop",
            ttft: modelID === flint ? 250 : 1000,
            tokensPerSecond: modelID === flint ? 100 : 20,
          } satisfies Omit<SessionV1.Assistant, "id" | "sessionID">,
        })),
      ).flat()
      yield* db.insert(MessageTable).values(rows).run()
      const workspace = "00000000-1234-1234-1234-000000000000"
      let requests = 0
      const posted: { model: string; provider: unknown }[] = []
      const routed: string[] = []
      const limits: Provider.Model["limit"][] = []
      let byok = false
      let alternative: "ambiguous" | "too-short" | "lower-than-advertised" | undefined
      let limitFlint = true
      const price = { prompt: "0", completion: "0" }
      const metadata = [glm, flint].map((id) => ({
        id,
        context_length: 160000,
        top_provider: { max_completion_tokens: 14000 },
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        supported_parameters: ["tools"],
        pricing: price,
      }))
      const fetcher = (async (request: RequestInfo | URL, init?: RequestInit) => {
        requests++
        const url = new URL(request instanceof Request ? request.url : request.toString())
        if (url.origin !== "https://openrouter.ai") throw new Error("Unexpected network call from fixture")
        const headers = new Headers(init?.headers)
        if (url.pathname === "/api/v1/models") {
          expect(url.searchParams.get("max_price")).toBe("0")
          return Response.json({ data: [...metadata, { ...metadata[0], id: "z-ai/glm-5.3" }] })
        }
        const model = metadata.find((item) => url.pathname === `/api/v1/models/${item.id}/endpoints`)
        if (model) {
          const authenticated = headers.get("Authorization") !== null
          if (authenticated) expect(headers.get("Authorization")).toBe("Bearer fixture-inference")
          const tag = model.id === glm ? "decart/fp4" : "recursive/bf16"
          const exact = {
            model_id: model.id,
            tag,
            status: 0,
            service_tier: null,
            context_length: authenticated && alternative === "too-short" ? 8000 :
              authenticated && alternative === "lower-than-advertised" ? 64000 : 100000,
            max_completion_tokens: authenticated && alternative === "too-short" ? 2000 : 8000,
            supported_parameters: ["tools"],
            supports_tool_choice: { auto: true },
            pricing: price,
          }
          const endpoints = [exact]
          if (authenticated && alternative === "ambiguous") endpoints.push({ ...exact, tag: `${tag}/us` })
          return Response.json({ data: { id: model.id, endpoints } })
        }
        if (url.pathname === "/api/v1/key") {
          expect(headers.get("Authorization")).toBe("Bearer fixture-inference")
          return Response.json({
            data: { workspace_id: workspace, is_management_key: false, is_provisioning_key: false },
          })
        }
        if (url.pathname === "/api/v1/private-endpoints") {
          expect(headers.get("Authorization")).toBe("Bearer fixture-policy")
          return Response.json({ data: [] })
        }
        if (url.pathname === "/api/v1/byok" || url.pathname === "/api/v1/routing/shadow-rules") {
          expect(headers.get("Authorization")).toBe("Bearer fixture-policy")
          expect(url.searchParams.get("workspace_id")).toBe(workspace)
          const data = byok && url.pathname.endsWith("/byok") ? [{ id: "active", disabled: false }] : []
          return Response.json({ data, total_count: data.length })
        }
        expect(url.pathname).toBe("/api/v1/chat/completions")
        expect(headers.get("Authorization")).toBe("Bearer fixture-inference")
        expect(init?.redirect).toBe("error")
        if (!init || typeof init.body !== "string") throw new Error("Missing fixture request body")
        const body = JSON.parse(init.body) as (typeof posted)[number]
        posted.push(body)
        if (body.model === flint && limitFlint)
          return Response.json(
            { error: { message: "No capacity" } },
            {
              status: 429,
              headers: { "Retry-After": "60" },
            },
          )
        return new Response(createChatStream("Fixture only"), { headers: { "Content-Type": "text/event-stream" } })
      }) as typeof fetch
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = { fetch: globalThis.fetch, key: process.env.OPENROUTER_FREE_MODE_POLICY_KEY }
          globalThis.fetch = fetcher
          process.env.OPENROUTER_FREE_MODE_POLICY_KEY = "fixture-policy"
          return previous
        }),
        (previous) =>
          Effect.sync(() => {
            globalThis.fetch = previous.fetch
            if (previous.key === undefined) delete process.env.OPENROUTER_FREE_MODE_POLICY_KEY
            else process.env.OPENROUTER_FREE_MODE_POLICY_KEY = previous.key
          }),
      )
      yield* Effect.acquireRelease(
        Effect.promise(() => FreeModePreference.set(directory, true, [])),
        () => Effect.promise(() => FreeModePreference.set(directory, false, [])),
      )
      let failedAuthReads = 0
      const failedAuth = {
        get: () => {
          failedAuthReads++
          return Effect.fail(new Auth.AuthError({ message: "Fixture auth read failed" }))
        },
        all: () => Effect.succeed({}),
        set: () => Effect.void,
        remove: () => Effect.void,
      }
      const withoutAuth = yield* FreeModeRuntime.ranked([]).pipe(Effect.provideService(Auth.Service, failedAuth))
      expect(withoutAuth).toEqual([])
      expect(failedAuthReads).toBe(1)
      const blockedByAuth = yield* FreeModeRuntime.select([], manual).pipe(
        Effect.provideService(Auth.Service, failedAuth),
        Effect.exit,
      )
      expect(Exit.isFailure(blockedByAuth) && Cause.squash(blockedByAuth.cause)).toBeInstanceOf(FreeMode.NoRouteError)
      expect(failedAuthReads).toBe(2)
      expect(requests).toBe(0)
      const run = () =>
        LLM.Service.use((svc) =>
          svc
            .stream({
              user,
              sessionID,
              model: manual,
              agent,
              system: [],
              tools: {},
              messages: [{ role: "user", content: "fixture" }],
              onRoute: (model) =>
                Effect.sync(() => {
                  routed.push(model.id)
                  limits.push(model.limit)
                }),
            })
            .pipe(Stream.runCollect),
        )
      const first = yield* Effect.exit(run())
      const failed = Exit.isFailure(first) || first.value.some((event) => event.type === "provider-error")
      expect(failed).toBe(true)
      expect(posted.map((body) => body.model)).toEqual([flint])
      limitFlint = false
      yield* run()
      expect(posted.map((body) => body.model)).toEqual([flint, glm])
      expect(routed).toEqual([flint, glm])
      expect(limits).toEqual([{ context: 100000, output: 8000 }, { context: 100000, output: 8000 }])
      expect(posted[1]?.provider).toEqual({
        allow_fallbacks: false,
        require_parameters: true,
        only: ["decart/fp4"],
        max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
      })
      const blocked = () => Effect.gen(function* () {
        const result = yield* Effect.exit(run())
        expect(Exit.isFailure(result)).toBe(true)
        expect(posted).toHaveLength(2)
      })
      for (const change of ["ambiguous", "too-short", "lower-than-advertised"] as const) {
        alternative = change
        yield* blocked()
      }
      alternative = undefined
      byok = true
      yield* blocked()
    }),
    {
      config: {
        enabled_providers: ["openrouter"],
        provider: {
          openrouter: {
            options: { apiKey: "fixture-inference" },
            models: {
              "z-ai/glm-5.3:free": { name: "Fixture GLM" },
              "recursive/flint-v1.1:free": { name: "Fixture Flint" },
            },
          },
        },
      },
    },
    10000,
  )
  it.instance(
    "routes FreeAI and anonymous Kilo through fresh provider catalog proofs without OpenRouter",
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const requested = yield* provider.getModel(ProviderV2.ID.openrouter, ModelV2.ID.make("inclusionai/ling-2.6-1t"))
      const freeai = ProviderV2.ID.make("freeai")
      const kilo = ProviderV2.ID.make("kilo")
      const opencode = ProviderV2.ID.make("opencode")
      const effectiveModel = (id: string, providerID: ProviderV2.ID): Provider.Model => ({
        ...requested,
        id: ModelV2.ID.make(id),
        providerID,
        api: { ...requested.api, id },
      })
      const items: Record<ProviderV2.ID, Provider.Info> = {
        [freeai]: {
          id: freeai,
          env: [],
          name: "FreeAI",
          source: "env",
          options: { apiKey: "fixture-freeai" },
          models: { "auto/coding:free": effectiveModel("auto/coding:free", freeai) },
        },
        [kilo]: {
          id: kilo,
          env: [],
          name: "Kilo",
          source: "env",
          options: { apiKey: "fixture-kilo-unused", organizationId: "unused" },
          models: { "kilo-auto/free": effectiveModel("kilo-auto/free", kilo) },
        },
      }
      const services = { ...provider, list: () => Effect.succeed(items) }
      const config = yield* Config.Service
      let denyCollection = false
      let free = true
      let kiloFree = true
      const requests: Request[] = []
      const fetcher: typeof fetch = Object.assign(
        async (...[url, init]: Parameters<typeof fetch>) => {
          const request = new Request(url, init)
          requests.push(request)
          expect(request.redirect).toBe("error")
          if (request.url === "https://www.freeai.com/api/v1/models")
            return Response.json({
              data: [{ id: "auto/coding:free", free, context_length: 128000 }],
            })
          if (request.url === "https://ai-gateway.kilo.ai/api/v1/models")
            return Response.json({
              data: [
                {
                  id: "kilo-auto/free",
                  context_length: 256000,
                  pricing: { prompt: "0", completion: kiloFree ? "0" : "1" },
                  supported_parameters: ["tools"],
                  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
                  top_provider: { max_completion_tokens: 32768 },
                },
              ],
            })
          if (!request.url.endsWith("/chat/completions")) throw new Error("Unexpected fixture request")
          const body = await request.clone().json() as { provider?: { data_collection?: string } }
          if (request.url.startsWith("https://ai-gateway.kilo.ai/") && body.provider?.data_collection === "deny")
            return Response.json({ error: { message: "No eligible upstream under privacy policy" } }, { status: 400 })
          return new Response(createChatStream("Fixture only"), { headers: { "Content-Type": "text/event-stream" } })
        },
        { preconnect() {} },
      )
      const zenModel: Provider.Model = {
        ...effectiveModel("big-pickle", opencode),
        name: "Big Pickle",
        catalogFree: true,
        api: { id: "big-pickle", url: "https://opencode.ai/zen/v1", npm: "@ai-sdk/openai-compatible" },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: 200000, input: 160000, output: 32000 },
        capabilities: {
          ...requested.capabilities,
          toolcall: true,
          input: { ...requested.capabilities.input, text: true },
          output: { ...requested.capabilities.output, text: true },
        },
      }
      const paidZenModel: Provider.Model = {
        ...zenModel,
        id: ModelV2.ID.make("gpt-5.5-pro"),
        name: "GPT-5.5 Pro",
        catalogFree: undefined,
        api: { ...zenModel.api, id: "gpt-5.5-pro" },
        cost: { input: 1, output: 1, cache: { read: 0, write: 0 } },
      }
      items[opencode] = {
        id: opencode,
        env: [],
        name: "OpenCode",
        source: "env",
        options: { fetch: OpenCodeZen.createFetch({ free: new Set(["big-pickle"]), upstream: fetcher }) },
        models: { "big-pickle": zenModel, "gpt-5.5-pro": paidZenModel },
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const prior = globalThis.fetch
          globalThis.fetch = fetcher
          return prior
        }),
        (prior) =>
          Effect.sync(() => {
            globalThis.fetch = prior
          }),
      )
      const withProviders = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(Provider.Service, services),
          Effect.provideService(Config.Service, {
            ...config,
            get: () => Effect.map(config.get(), (current): ConfigV1.Info => ({
              ...current,
              free_mode: denyCollection ? { kilo_data_collection: "deny" } : undefined,
            })),
          }),
          Effect.provideService(Auth.Service, {
            get: () => Effect.succeed(undefined),
            all: () => Effect.succeed({}),
            set: () => Effect.void,
            remove: () => Effect.void,
          }),
        )
      const available = yield* FreeModeRuntime.ranked([]).pipe(withProviders)
      expect(available.map((item) => [item.providerID, item.id])).toEqual([
        [freeai, "auto/coding:free"],
        [kilo, "kilo-auto/free"],
        [opencode, "big-pickle"],
      ])
      const pinnedZen = yield* FreeModeRuntime.ranked(["opencode:big-pickle"]).pipe(withProviders)
      expect(pinnedZen.find((item) => item.providerID === opencode && item.id === "big-pickle")?.pinned).toBe(true)
      const select = (pins: string[]) => FreeModeRuntime.select(pins, requested).pipe(withProviders)
      const a = yield* select(["freeai:auto/coding:free"])
      const b = yield* select(["kilo:kilo-auto/free"])
      const c = yield* select(["opencode:big-pickle"])
      expect(c.model.providerID).toBe(opencode)
      expect(c.model.id).toBe(ModelV2.ID.make("big-pickle"))
      const originalFreeAIForAuto = items[freeai]
      const originalKiloForAuto = items[kilo]
      items[freeai] = { ...originalFreeAIForAuto, models: {} }
      items[kilo] = { ...originalKiloForAuto, models: {} }
      const automatic = yield* FreeModeRuntime.select([], requested).pipe(withProviders)
      expect(automatic.model.providerID).toBe(opencode)
      expect(automatic.model.id).toBe(ModelV2.ID.make("big-pickle"))
      items[freeai] = originalFreeAIForAuto
      items[kilo] = originalKiloForAuto
      const zenSession = "ses_00000000-0000-4000-8000-000000000000"
      const zenRequest = "msg_fixture_request"
      const send = (selected: typeof a) =>
        Effect.tryPromise(
          () =>
            streamText({
              model: selected.language,
              prompt: "Fixture only",
              maxRetries: 0,
              headers:
                selected.model.providerID === opencode
                  ? {
                      "x-opencode-project": "prj_fixture",
                      "x-opencode-session": zenSession,
                      "x-opencode-request": zenRequest,
                      "x-opencode-client": "cli",
                    }
                  : undefined,
            }).text,
        )
      for (const item of [a, b, c]) {
        const prior = requests.length
        expect(yield* send(item)).toBe("Fixture only")
        expect(requests.slice(prior).map((request) => request.method)).toEqual(
          item.model.providerID === opencode ? ["POST"] : ["GET", "POST"],
        )
      }
      const posts = requests.filter((request) => request.method === "POST")
      expect(
        posts.map((request) => [
          request.url,
          request.headers.get("authorization"),
          request.headers.get("X-KiloCode-OrganizationId"),
        ]),
      ).toEqual([
        ["https://www.freeai.com/api/v1/chat/completions", "Bearer fixture-freeai", null],
        ["https://ai-gateway.kilo.ai/api/v1/chat/completions", null, null],
        ["https://opencode.ai/zen/v1/chat/completions", "Bearer public", null],
      ])
      const zenPost = posts[2]!
      expect(zenPost.headers.get("x-opencode-project")).toBe("prj_fixture")
      expect(zenPost.headers.get("x-opencode-session")).toBe(zenSession)
      expect(zenPost.headers.get("x-opencode-session-id")).toBe(zenSession)
      expect(zenPost.headers.get("x-opencode-request")).toBe(zenRequest)
      expect(zenPost.headers.get("x-opencode-client")).toBe("cli")
      expect(yield* Effect.promise(() => zenPost.clone().json())).toMatchObject({ model: "big-pickle", stream: true })
      expect(yield* Effect.promise(() => posts[0]!.json())).toMatchObject({ model: "auto/coding:free" })
      const kiloBody = yield* Effect.promise(() => posts[1]!.json())
      expect(kiloBody).toMatchObject({ model: "kilo-auto/free" })
      expect(kiloBody).not.toHaveProperty("provider")
      // Switch the opt-in while the SDK model remains selected. Refusal from
      // the vendor must not lead to a second request with collection allowed.
      denyCollection = true
      const countBeforeDeny = requests.length
      expect(Exit.isFailure(yield* Effect.exit(send(b)))).toBe(true)
      const strict = requests.slice(countBeforeDeny)
      expect(strict.map((request) => request.method)).toEqual(["GET", "POST"])
      expect(strict[1]!.headers.get("authorization")).toBeNull()
      expect(strict[1]!.headers.get("X-KiloCode-OrganizationId")).toBeNull()
      expect(yield* Effect.promise(() => strict[1]!.json())).toMatchObject({
        model: "kilo-auto/free",
        provider: { data_collection: "deny" },
      })
      const originalFreeAI = items[freeai]
      const originalKilo = items[kilo]
      const originalOpenCode = items[opencode]
      // Emulate the actual effective Provider.list filtering, which keeps a
      // provider when a different model remains. The fixture catalogs still
      // advertise both free routes and must not override the local selection.
      items[freeai] = { ...originalFreeAI, models: { "auto/chat:free": effectiveModel("auto/chat:free", freeai) } }
      items[kilo] = { ...originalKilo, models: { "kilo-auto/small": effectiveModel("kilo-auto/small", kilo) } }
      items[opencode] = { ...originalOpenCode, models: {} }
      const countBeforePolicy = requests.length
      expect(yield* FreeModeRuntime.ranked([]).pipe(withProviders)).toEqual([])
      expect(Exit.isFailure(yield* Effect.exit(select([])))).toBe(true)
      expect(requests).toHaveLength(countBeforePolicy)
      // A client can hold a previously selected SDK instance across a reload.
      // The remote catalog is still free; the final local policy must veto it.
      for (const item of [a, b, c]) expect(Exit.isFailure(yield* Effect.exit(send(item)))).toBe(true)
      expect(requests.slice(countBeforePolicy).map((request) => request.method)).toEqual(["GET", "GET"])
      items[freeai] = originalFreeAI
      items[kilo] = originalKilo
      items[opencode] = originalOpenCode
      const countBeforeZenConfig = requests.length
      items[opencode] = {
        ...originalOpenCode,
        options: { ...originalOpenCode.options, baseURL: "https://example.invalid" },
      }
      expect(Exit.isFailure(yield* Effect.exit(send(c)))).toBe(true)
      expect(requests).toHaveLength(countBeforeZenConfig)
      items[opencode] = originalOpenCode
      free = false
      expect((yield* select([])).model.providerID).toBe(kilo)
      const unavailablePin = yield* FreeModeRuntime.select(["freeai:auto/coding:free"], a.model).pipe(
        withProviders,
        Effect.exit,
      )
      expect(Exit.isFailure(unavailablePin)).toBe(true)
      kiloFree = false
      for (const item of [a, b]) expect(Exit.isFailure(yield* Effect.exit(send(item)))).toBe(true)
      expect(yield* send(c)).toBe("Fixture only")
      expect(requests.filter((request) => request.method === "POST")).toHaveLength(5)
      expect((yield* FreeModeRuntime.ranked([]).pipe(withProviders)).map((item) => [item.providerID, item.id])).toEqual(
        [[opencode, "big-pickle"]],
      )
    }),
    {
      config: {
        enabled_providers: ["openrouter"],
        provider: { openrouter: { options: { apiKey: "unused-fixture" } } },
      },
    },
  )
  type ProviderModelPolicy = Pick<NonNullable<ConfigV1.Info["provider"]>[string], "blacklist" | "whitelist">
  for (const [name, freeaiPolicy, kiloPolicy, allowed] of [
    [
      "blacklist on FreeAI, whitelist excluding Kilo",
      { blacklist: ["auto/coding:free"] },
      { whitelist: ["kilo-auto/small"] },
      false,
    ],
    [
      "whitelist excluding FreeAI, blacklist on Kilo",
      { whitelist: ["auto/chat:free"] },
      { blacklist: ["kilo-auto/free"] },
      false,
    ],
    [
      "whitelists allowing both providers' routes",
      { whitelist: ["auto/coding:free", "auto/chat:free"] },
      { whitelist: ["kilo-auto/free", "kilo-auto/small"] },
      true,
    ],
  ] satisfies [string, ProviderModelPolicy, ProviderModelPolicy, boolean][]) {
    it.instance(
      `respects effective model policy: ${name}`,
      Effect.gen(function* () {
        const provider = yield* Provider.Service
        const freeaiID = ProviderV2.ID.make("freeai")
        const kiloID = ProviderV2.ID.make("kilo")
        const eligibilityRequests: string[] = []
        const fetcher: typeof fetch = Object.assign(
          async (...[url, init]: Parameters<typeof fetch>) => {
            const request = new Request(url, init)
            if (request.redirect === "error" || request.method === "POST") eligibilityRequests.push(request.url)
            if (request.url === "https://www.freeai.com/api/v1/models")
              return Response.json({
                data: [
                  { id: "auto/coding:free", free: true, context_length: 128000 },
                  { id: "auto/chat:free", free: true, context_length: 128000 },
                ],
              })
            if (request.url === "https://ai-gateway.kilo.ai/api/v1/models")
              return Response.json({
                data: [
                  {
                    id: "kilo-auto/free",
                    context_length: 256000,
                    pricing: { prompt: "0", completion: "0" },
                    supported_parameters: ["tools"],
                    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
                    top_provider: { max_completion_tokens: 32768 },
                  },
                ],
              })
            throw new Error("Unexpected fixture request")
          },
          { preconnect() {} },
        )
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const prior = globalThis.fetch
            globalThis.fetch = fetcher
            return prior
          }),
          (prior) =>
            Effect.sync(() => {
              globalThis.fetch = prior
            }),
        )
        const listed = yield* provider.list()
        expect(listed[freeaiID]?.models["auto/chat:free"]).toBeDefined()
        expect(listed[kiloID]?.models["kilo-auto/small"]).toBeDefined()
        expect(!!listed[freeaiID]?.models["auto/coding:free"]).toBe(allowed)
        expect(!!listed[kiloID]?.models["kilo-auto/free"]).toBe(allowed)
        const provideAuth = Effect.provideService(Auth.Service, {
          get: () => Effect.succeed(undefined),
          all: () => Effect.succeed({}),
          set: () => Effect.void,
          remove: () => Effect.void,
        })
        const ranked = yield* FreeModeRuntime.ranked([]).pipe(provideAuth)
        expect(ranked.map((candidate) => candidate.id)).toEqual(allowed ? ["auto/coding:free", "kilo-auto/free"] : [])
        const select = yield* FreeModeRuntime.select([], listed[freeaiID]!.models["auto/chat:free"]!).pipe(
          provideAuth,
          Effect.exit,
        )
        expect(Exit.isSuccess(select)).toBe(allowed)
        expect(eligibilityRequests).toHaveLength(allowed ? 4 : 0)
      }),
      {
        config: {
          enabled_providers: ["freeai", "kilo"],
          provider: {
            freeai: {
              ...freeaiPolicy,
              options: { apiKey: "fixture-freeai" },
              models: {
                "auto/chat:free": { name: "Fixture FreeAI Chat" },
                "auto/coding:free": { name: "Fixture FreeAI Coding" },
              },
            },
            kilo: {
              ...kiloPolicy,
              options: { apiKey: "fixture-kilo-unused" },
              models: {
                "kilo-auto/small": { name: "Fixture Kilo Small" },
                "kilo-auto/free": { name: "Fixture Kilo Free" },
              },
            },
          },
        },
      },
    )
  }
  const vivgridFixture = { providerID: "vivgrid", modelID: "gemini-3.1-pro-preview" }
  it.instance(
    "sends temperature, tokens, and reasoning options for openai-compatible models",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(vivgridFixture.providerID, vivgridFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream("Hello"), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(vivgridFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-1")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
          temperature: 0.4,
          topP: 0.8,
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-1"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(vivgridFixture.providerID), modelID: resolved.id, variant: "high" },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const body = capture.body
        const headers = capture.headers
        const url = capture.url

        expect(url.pathname.startsWith("/v1/")).toBe(true)
        expect(url.pathname.endsWith("/chat/completions")).toBe(true)
        expect(headers.get("Authorization")).toBe("Bearer test-key")

        expect(body.model).toBe(resolved.api.id)
        expect(body.temperature).toBe(0.4)
        expect(body.top_p).toBe(0.8)
        expect(body.stream).toBe(true)

        const maxTokens = (body.max_tokens as number | undefined) ?? (body.max_output_tokens as number | undefined)
        const expectedMaxTokens = ProviderTransform.maxOutputTokens(resolved)
        expect(maxTokens).toBe(expectedMaxTokens)

        const reasoning = (body.reasoningEffort as string | undefined) ?? (body.reasoning_effort as string | undefined)
        expect(reasoning).toBe("high")
      }),
    {
      config: () => ({
        enabled_providers: [vivgridFixture.providerID],
        provider: {
          [vivgridFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  const cerebrasFixture = { providerID: "cerebras", modelID: "gpt-oss-120b" }
  it.instance(
    "replays Cerebras assistant reasoning using the provider-supported field",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(cerebrasFixture.providerID, cerebrasFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream("Hello"), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(cerebrasFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-cerebras-reasoning")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-cerebras-reasoning"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(cerebrasFixture.providerID), modelID: resolved.id },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [
            { role: "user", content: "Hello" },
            {
              role: "assistant",
              content: [
                { type: "reasoning", text: "thinking" },
                { type: "text", text: "Previous answer" },
              ],
            },
            { role: "user", content: "Continue" },
          ] satisfies ModelMessage[],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const messages = capture.body.messages as Array<Record<string, unknown>>
        const assistant = messages.find((msg) => msg.role === "assistant")

        expect(assistant?.reasoning).toBe("thinking")
        expect(assistant && "reasoning_content" in assistant).toBe(false)
      }),
    {
      config: () => ({
        enabled_providers: [cerebrasFixture.providerID],
        provider: {
          [cerebrasFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  const mistralFixture = { providerID: "mistral", modelID: "mistral-small-latest" }
  it.instance(
    "replays native Mistral reasoning from chat history",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(mistralFixture.providerID, mistralFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          createEventResponse(
            [
              {
                id: "chatcmpl-mistral",
                object: "chat.completion.chunk",
                created: 0,
                model: fixture.model.id,
                choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }],
              },
              {
                id: "chatcmpl-mistral",
                object: "chat.completion.chunk",
                created: 0,
                model: fixture.model.id,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              },
            ],
            true,
          ),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(mistralFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-mistral-reasoning")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-mistral-reasoning"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(mistralFixture.providerID), modelID: resolved.id },
        } satisfies SessionV1.User

        const thinking = {
          type: "thinking",
          thinking: [
            { type: "text", text: "thinking" },
            {
              type: "tool_reference",
              tool: "web_search",
              title: "Example result",
              url: "https://example.com/tool",
              favicon: "https://example.com/favicon.ico",
              description: "Example description",
            },
            { type: "reference", reference_ids: [1, "source-2"] },
          ],
          closed: true,
          signature: "sig-123",
        }

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [
            { role: "user", content: "Hello" },
            {
              role: "assistant",
              content: [
                {
                  type: "reasoning",
                  text: "thinking",
                  providerOptions: { mistral: { thinking } },
                },
                { type: "text", text: "Previous answer" },
              ],
            },
            { role: "user", content: "Continue" },
          ] satisfies ModelMessage[],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const messages = capture.body.messages as Array<Record<string, unknown>>
        expect(messages.find((message) => message.role === "assistant")).toEqual({
          role: "assistant",
          content: [thinking, { type: "text", text: "Previous answer" }],
        })
      }),
    {
      config: () => ({
        enabled_providers: [mistralFixture.providerID],
        provider: {
          [mistralFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  const alibabaQwenFixture = { providerID: "alibaba", modelID: "qwen-plus" }
  it.instance(
    "service stream cancellation cancels provider response body promptly",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(alibabaQwenFixture.providerID, alibabaQwenFixture.modelID)
        const pending = waitStreamingRequest("/chat/completions")

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(alibabaQwenFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-service-abort")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info
        const user = {
          id: MessageID.make("msg_user-service-abort"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(alibabaQwenFixture.providerID), modelID: resolved.id },
        } satisfies SessionV1.User

        const fiber = yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        }).pipe(Effect.exit, Effect.forkScoped)

        yield* Effect.promise(() => pending.request)
        yield* Fiber.interrupt(fiber)

        yield* Effect.promise(() => Promise.race([pending.responseCanceled, timeout(500)]))
        const exit = yield* Fiber.await(fiber)
        // Fiber.await returns an Exit<Exit<...>>. Unwrap once.
        const inner = Exit.isSuccess(exit) ? exit.value : exit
        expect(Exit.isFailure(inner)).toBe(true)
        if (Exit.isFailure(inner)) {
          expect(Cause.hasInterrupts(inner.cause)).toBe(true)
        }
        yield* Effect.promise(() => Promise.race([pending.requestAborted, timeout(500)]).catch(() => undefined))
      }),
    {
      config: () => ({
        enabled_providers: [alibabaQwenFixture.providerID],
        provider: {
          [alibabaQwenFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "keeps tools enabled by prompt permissions",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(alibabaQwenFixture.providerID, alibabaQwenFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream("Hello"), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(alibabaQwenFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-tools")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "question", pattern: "*", action: "deny" }],
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-tools"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(alibabaQwenFixture.providerID), modelID: resolved.id },
          tools: { question: true },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          permission: [{ permission: "question", pattern: "*", action: "allow" }],
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {
            question: tool({
              description: "Ask a question",
              inputSchema: z.object({}),
              execute: async () => ({ output: "" }),
            }),
          },
        })

        const capture = yield* Effect.promise(() => request)
        const tools = capture.body.tools as Array<{ function?: { name?: string } }> | undefined
        expect(tools?.some((item) => item.function?.name === "question")).toBe(true)
      }),
    {
      config: () => ({
        enabled_providers: [alibabaQwenFixture.providerID],
        provider: {
          [alibabaQwenFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "finish stays visible to deny-by-default agents while denied tools are filtered",
    () =>
      Effect.gen(function* () {
        const fixture = loadFixture(alibabaQwenFixture.providerID, alibabaQwenFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream("Hello"), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(alibabaQwenFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-finish-tool")
        // The review subagent's ruleset: deny-by-default with read-only allows.
        const agent = {
          name: "review",
          mode: "subagent",
          options: {},
          permission: Permission.fromConfig({
            "*": "deny",
            read: "allow",
            grep: "allow",
            glob: "allow",
            list: "allow",
            webfetch: "allow",
          }),
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-finish-tool"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(alibabaQwenFixture.providerID), modelID: resolved.id },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          permission: [{ permission: "task", pattern: "*", action: "deny" }],
          system: ["You are a reviewer."],
          messages: [{ role: "user", content: "Review this diff" }],
          tools: {
            finish: tool({
              description: "Finish",
              inputSchema: z.object({ result: z.string() }),
              execute: async () => ({ output: "" }),
            }),
            read: tool({
              description: "Read",
              inputSchema: z.object({ path: z.string() }),
              execute: async () => ({ output: "" }),
            }),
            bash: tool({
              description: "Shell",
              inputSchema: z.object({ command: z.string() }),
              execute: async () => ({ output: "" }),
            }),
          },
        })

        const capture = yield* Effect.promise(() => request)
        const tools = capture.body.tools as Array<{ function?: { name?: string } }> | undefined
        const names = tools?.map((item) => item.function?.name)
        // The denied capability tool is filtered, but the finish protocol tool
        // survives: without it a subagent cannot end its turn and the session
        // wedges in finish nudges.
        expect(names).toContain("finish")
        expect(names).toContain("read")
        expect(names).not.toContain("bash")
      }),
    {
      config: () => ({
        enabled_providers: [alibabaQwenFixture.providerID],
        provider: {
          [alibabaQwenFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "sends responses API payload for OpenAI models",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model

        const responseChunks = [
          {
            type: "response.created",
            response: {
              id: "resp-1",
              created_at: Math.floor(Date.now() / 1000),
              model: model.id,
              service_tier: null,
            },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "message", id: "item-1", status: "in_progress", role: "assistant", content: [] },
          },
          {
            type: "response.content_part.added",
            item_id: "item-1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: "item-1",
            delta: "Hello",
            logprobs: null,
          },
          {
            type: "response.completed",
            response: {
              incomplete_details: null,
              usage: {
                input_tokens: 1,
                input_tokens_details: null,
                output_tokens: 1,
                output_tokens_details: null,
              },
              service_tier: null,
            },
          },
        ]
        const request = waitRequest("/responses", createEventResponse(responseChunks, true))

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-2")
        const agent = {
          name: "test",
          mode: "primary",
          options: { reasoningMode: "pro" },
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
          temperature: 0.2,
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-2"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id, variant: "high" },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const body = capture.body

        expect(capture.url.pathname.endsWith("/responses")).toBe(true)
        expect(body.model).toBe(resolved.api.id)
        expect(body.stream).toBe(true)
        expect((body.reasoning as { effort?: string } | undefined)?.effort).toBe("high")
        expect((body.reasoning as { mode?: string } | undefined)?.mode).toBe("pro")

        const maxTokens = body.max_output_tokens as number | undefined
        expect(maxTokens).toBe(undefined) // match codex cli behavior
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, `${state.server!.url.origin}/v1`) },
  )

  it.instance(
    "keeps supported OpenAI models on AI SDK path when native flag is off",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        const request = waitRequest(
          "/responses",
          createEventResponse(
            [
              {
                type: "response.created",
                response: {
                  id: "resp-flag-off",
                  created_at: Math.floor(Date.now() / 1000),
                  model: model.id,
                  service_tier: null,
                },
              },
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { type: "message", id: "item-flag-off", status: "in_progress", role: "assistant", content: [] },
              },
              {
                type: "response.content_part.added",
                item_id: "item-flag-off",
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              },
              {
                type: "response.output_text.delta",
                item_id: "item-flag-off",
                delta: "Flag off",
                logprobs: null,
              },
              {
                type: "response.completed",
                response: {
                  incomplete_details: null,
                  usage: {
                    input_tokens: 1,
                    input_tokens_details: null,
                    output_tokens: 1,
                    output_tokens_details: null,
                  },
                  service_tier: null,
                },
              },
            ],
            true,
          ),
        )
        const failingNativeClient = Layer.succeed(
          LLMClient.Service,
          LLMClient.Service.of({
            prepare: () => Effect.die(new Error("native LLM client should not be used when the flag is off")),
            stream: () => Stream.die(new Error("native LLM client should not be used when the flag is off")),
            generate: () => Effect.die(new Error("native LLM client should not be used when the flag is off")),
          }),
        )

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-native-flag-off")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        yield* drainWith(
          AppNodeBuilder.build(LLM.node, [
            [LayerNodePlatform.llmClient, failingNativeClient],
            [RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: false })],
          ]),
          {
            user: {
              id: MessageID.make("msg_user-native-flag-off"),
              sessionID,
              role: "user",
              time: { created: Date.now() },
              agent: agent.name,
              model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id, variant: "high" },
            } satisfies SessionV1.User,
            sessionID,
            model: resolved,
            agent,
            system: ["You are a helpful assistant."],
            messages: [{ role: "user", content: "Hello" }],
            tools: {},
          },
        )

        const capture = yield* Effect.promise(() => request)
        expect(capture.url.pathname.endsWith("/responses")).toBe(true)
        expect(capture.body.model).toBe(resolved.api.id)
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, `${state.server!.url.origin}/v1`) },
  )

  it.instance(
    "streams OpenAI through native runtime when opted in",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        const chunks = [
          { type: "response.created", response: { id: "resp-native" } },
          {
            type: "response.output_item.added",
            item: { type: "message", id: "item-native", status: "in_progress" },
          },
          { type: "response.output_text.delta", item_id: "item-native", delta: "Hello native" },
          {
            type: "response.completed",
            response: {
              incomplete_details: null,
              usage: {
                input_tokens: 1,
                input_tokens_details: null,
                output_tokens: 1,
                output_tokens_details: null,
              },
            },
          },
        ]
        const request = waitRequest("/responses", createEventResponse(chunks, true))

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-native")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
          temperature: 0.2,
        } satisfies Agent.Info

        yield* drainWith(llmLayerWithExecutor({ flags: { experimentalNativeLlm: true } }), {
          user: {
            id: MessageID.make("msg_user-native"),
            sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: agent.name,
            model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id, variant: "high" },
          } satisfies SessionV1.User,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        expect(capture.url.pathname.endsWith("/responses")).toBe(true)
        expect(capture.headers.get("Authorization")).toBe("Bearer test-openai-key")
        expect(capture.body.model).toBe(model.id)
        expect(capture.body.stream).toBe(true)
        expect((capture.body.reasoning as { effort?: string } | undefined)?.effort).toBe("high")
        expect(capture.body.include).toEqual(["reasoning.encrypted_content"])
        expect(JSON.stringify(capture.body.input)).toContain("You are a helpful assistant.")
        expect(capture.body.input).toContainEqual({ role: "user", content: [{ type: "input_text", text: "Hello" }] })
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, `${state.server!.url.origin}/v1`) },
  )

  it.instance(
    "aborts a runaway native stream at the generation cap",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        // 500 x 1k-char deltas: the issue #89 shape (model stuck generating).
        // The stub bypasses HTTP so the test pins the guard on the native
        // path, not the transport.
        const runawayNativeClient = Layer.succeed(
          LLMClient.Service,
          LLMClient.Service.of({
            prepare: () => Effect.die(new Error("native prepare should not be called in this test")),
            stream: () =>
              Stream.fromIterable([
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.textStart({ id: "text-1" }),
                // Distinct text per delta so the repetition guard (#94) stays quiet and
                // only the character cap can stop the stream.
                ...Array.from({ length: 500 }, (_, index) =>
                  LLMEvent.textDelta({
                    id: "text-1",
                    text: Array.from({ length: 100 }, (_, part) => `${index}-${part}:${(index * 7919 + part * 104729) % 99991};`)
                      .join("")
                      .slice(0, 1000)
                      .padEnd(1000, "x"),
                  }),
                ),
              ]),
            generate: () => Effect.die(new Error("native generate should not be called in this test")),
          }),
        )

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-native-generation-cap")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        // Run in a fresh runtime so the flag/client overrides rebuild LLM
        // instead of reusing the outer test environment's memoized layer
        // (which ran the AI-SDK path with default flags). The error is flipped
        // inside the runtime so the guard's Fail keeps its identity across the
        // promise boundary (drainWith would turn it into a Die).
        const instanceRef = yield* InstanceRef
        if (!instanceRef) return yield* Effect.die("InstanceRef not provided")
        const error = yield* Effect.promise(() =>
          Effect.runPromise(
            LLM.Service.use((svc) =>
              svc
                .stream({
                  user: {
                    id: MessageID.make("msg_user-native-generation-cap"),
                    sessionID,
                    role: "user",
                    time: { created: Date.now() },
                    agent: agent.name,
                    model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id, variant: "high" },
                  } satisfies SessionV1.User,
                  sessionID,
                  model: resolved,
                  agent,
                  system: ["You are a helpful assistant."],
                  messages: [{ role: "user", content: "Hello" }],
                  tools: {},
                })
                .pipe(Stream.runDrain, Effect.flip),
            ).pipe(
              Effect.provide(
                AppNodeBuilder.build(LLM.node, [
                  [LayerNodePlatform.llmClient, runawayNativeClient],
                  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalNativeLlm: true, generationCharMax: 10_000 })],
                ]),
              ),
              Effect.provideService(InstanceRef, instanceRef),
            ),
          ),
        )

        expect(error).toBeInstanceOf(GenerationLimit.GenerationLimitExceededError)
        if (!(error instanceof GenerationLimit.GenerationLimitExceededError)) return
        expect(error.maxChars).toBe(10_000)
        expect(error.seenChars).toBeGreaterThan(10_000)
        expect(error.message).toContain(GenerationLimit.GENERATION_LIMIT_MESSAGE)

        // Close the runaway → abort → no-retry chain for the native-produced
        // error: it must surface clearly and never be retried. (The processor
        // stop itself is covered in generation-limit.test.ts.)
        const parsed = MessageV2.fromError(error, { providerID: ProviderV2.ID.make("openai") })
        expect(parsed.name).toBe("UnknownError")
        const surfaced = typeof parsed.data === "object" && parsed.data !== null && "message" in parsed.data
          ? parsed.data.message
          : undefined
        expect(surfaced).toContain(GenerationLimit.GENERATION_LIMIT_MESSAGE)
        expect(SessionRetry.retryable(parsed, "openai")).toBeUndefined()
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, `${state.server!.url.origin}/v1`) },
  )

  it.instance(
    "aborts a looping stream through the repetition guard",
    () =>
      Effect.gen(function* () {
        // The issue #94 shape: the same sentence regenerated verbatim without
        // ever reaching a tool call, streamed by a real provider response.
        // The guard sits on the single choke point in LLM.stream, so this
        // covers the default ai-sdk runtime wiring end to end.
        const fixture = loadFixture(vivgridFixture.providerID, vivgridFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream(`${"The file I need is packages/core/src/fs-util.ts. Let me read it:"}\n`.repeat(30)), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(vivgridFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-repetition")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        const error = yield* LLM.Service.use((svc) =>
          svc
            .stream({
              user: {
                id: MessageID.make("msg_user-repetition"),
                sessionID,
                role: "user",
                time: { created: Date.now() },
                agent: agent.name,
                model: { providerID: ProviderV2.ID.make(vivgridFixture.providerID), modelID: resolved.id },
              } satisfies SessionV1.User,
              sessionID,
              model: resolved,
              agent,
              system: ["You are a helpful assistant."],
              messages: [{ role: "user", content: "Hello" }],
              tools: {},
            })
            .pipe(Stream.runDrain, Effect.flip),
        )

        yield* Effect.promise(() => request)

        expect(error).toBeInstanceOf(RepetitionGuard.RepetitionDetectedError)
        if (!(error instanceof RepetitionGuard.RepetitionDetectedError)) return
        expect(error.message).toContain(RepetitionGuard.REPETITION_MESSAGE)

        // Close the loop → abort → no-retry chain: it must surface clearly
        // and never be retried. (The processor stop itself is covered in
        // repetition-guard.test.ts.)
        const parsed = MessageV2.fromError(error, { providerID: ProviderV2.ID.make(vivgridFixture.providerID) })
        expect(parsed.name).toBe("UnknownError")
        const surfaced = typeof parsed.data === "object" && parsed.data !== null && "message" in parsed.data
          ? parsed.data.message
          : undefined
        expect(surfaced).toContain(RepetitionGuard.REPETITION_MESSAGE)
        expect(SessionRetry.retryable(parsed, vivgridFixture.providerID)).toBeUndefined()
      }),
    {
      config: () => ({
        enabled_providers: [vivgridFixture.providerID],
        provider: {
          [vivgridFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "repetition guard thresholds reach the stream through runtime flags",
    () =>
      Effect.gen(function* () {
        // Same looping response, but both repetition rules disabled via
        // flags: it must drain cleanly, proving the env override flows from
        // RuntimeFlags into the guard on the stream.
        const fixture = loadFixture(vivgridFixture.providerID, vivgridFixture.modelID)
        const request = waitRequest(
          "/chat/completions",
          new Response(createChatStream(`${"The file I need is packages/core/src/fs-util.ts. Let me read it:"}\n`.repeat(30)), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        )

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(vivgridFixture.providerID),
          ModelV2.ID.make(fixture.model.id),
        )
        const sessionID = SessionID.make("session-test-repetition-disabled")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        yield* drainWith(llmLayerWithExecutor({ flags: { repetitionLineRepeats: 0, repetitionUnitRepeats: 0 } }), {
          user: {
            id: MessageID.make("msg_user-repetition-disabled"),
            sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: agent.name,
            model: { providerID: ProviderV2.ID.make(vivgridFixture.providerID), modelID: resolved.id },
          } satisfies SessionV1.User,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        })

        yield* Effect.promise(() => request)
      }),
    {
      config: () => ({
        enabled_providers: [vivgridFixture.providerID],
        provider: {
          [vivgridFixture.providerID]: {
            options: { apiKey: "test-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "uses injected native request executor for tool calls",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        const chunks = [
          {
            type: "response.output_item.added",
            item: { type: "function_call", id: "item-injected-tool", call_id: "call-injected-tool", name: "lookup" },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "item-injected-tool",
            delta: '{"query":"weather"}',
          },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "item-injected-tool",
              call_id: "call-injected-tool",
              name: "lookup",
              arguments: '{"query":"weather"}',
            },
          },
          {
            type: "response.completed",
            response: { incomplete_details: null, usage: { input_tokens: 1, output_tokens: 1 } },
          },
        ]
        let captured: Record<string, unknown> | undefined
        let executed: unknown
        const executor = Layer.succeed(
          RequestExecutor.Service,
          RequestExecutor.Service.of({
            execute: (request) =>
              Effect.gen(function* () {
                const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
                captured = (yield* Effect.promise(() => web.json())) as Record<string, unknown>
                return HttpClientResponse.fromWeb(request, createEventResponse(chunks, true))
              }),
          }),
        )

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-native-injected-tool")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        yield* drainWith(llmLayerWithExecutor({ executor, flags: { experimentalNativeLlm: true } }), {
          user: {
            id: MessageID.make("msg_user-native-injected-tool"),
            sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: agent.name,
            model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id },
          } satisfies SessionV1.User,
          sessionID,
          model: resolved,
          agent,
          system: [],
          messages: [{ role: "user", content: "Use lookup" }],
          tools: {
            lookup: tool({
              description: "Lookup data",
              inputSchema: z.object({ query: z.string() }),
              execute: async (args, options) => {
                executed = { args, toolCallId: options.toolCallId }
                return { output: "looked up" }
              },
            }),
          },
        })

        expect(captured?.model).toBe(model.id)
        expect(captured?.tools).toEqual([
          {
            type: "function",
            name: "lookup",
            description: "Lookup data",
            strict: false,
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
              $schema: "http://json-schema.org/draft-07/schema#",
            },
          },
        ])
        expect(executed).toEqual({ args: { query: "weather" }, toolCallId: "call-injected-tool" })
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, "https://injected-openai.test/v1") },
  )

  it.instance(
    "executes OpenAI tool calls through native runtime",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        const chunks = [
          {
            type: "response.output_item.added",
            item: { type: "function_call", id: "item-native-tool", call_id: "call-native-tool", name: "lookup" },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "item-native-tool",
            delta: '{"query":"weather"}',
          },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "item-native-tool",
              call_id: "call-native-tool",
              name: "lookup",
              arguments: '{"query":"weather"}',
            },
          },
          {
            type: "response.completed",
            response: { incomplete_details: null, usage: { input_tokens: 1, output_tokens: 1 } },
          },
        ]
        const request = waitRequest("/responses", createEventResponse(chunks, true))
        let executed: unknown

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-native-tool")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        yield* drainWith(llmLayerWithExecutor({ flags: { experimentalNativeLlm: true } }), {
          user: {
            id: MessageID.make("msg_user-native-tool"),
            sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: agent.name,
            model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id },
          } satisfies SessionV1.User,
          sessionID,
          model: resolved,
          agent,
          system: [],
          messages: [{ role: "user", content: "Use lookup" }],
          tools: {
            lookup: tool({
              description: "Lookup data",
              inputSchema: z.object({ query: z.string() }),
              execute: async (args, options) => {
                executed = { args, toolCallId: options.toolCallId }
                return { output: "looked up" }
              },
            }),
          },
        })

        const capture = yield* Effect.promise(() => request)
        expect(capture.body.tools).toEqual([
          {
            type: "function",
            name: "lookup",
            description: "Lookup data",
            strict: false,
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
              $schema: "http://json-schema.org/draft-07/schema#",
            },
          },
        ])
        expect(executed).toEqual({ args: { query: "weather" }, toolCallId: "call-native-tool" })
      }),
    {
      config: () => {
        const model = loadFixture("openai", "gpt-5.2").model
        return {
          enabled_providers: ["openai"],
          provider: {
            openai: {
              name: "OpenAI",
              env: ["OPENAI_API_KEY"],
              npm: "@ai-sdk/openai",
              api: "https://api.openai.com/v1",
              models: { [model.id]: JSON.parse(JSON.stringify(model)) as ConfigModel },
              options: { apiKey: "test-openai-key", baseURL: `${state.server!.url.origin}/v1` },
            },
          },
        }
      },
    },
  )

  it.instance(
    "accepts user image attachments as data URLs for OpenAI models",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("openai", "gpt-5.2").model
        const chunks = [
          {
            type: "response.created",
            response: {
              id: "resp-data-url",
              created_at: Math.floor(Date.now() / 1000),
              model: model.id,
              service_tier: null,
            },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "message", id: "item-data-url", status: "in_progress", role: "assistant", content: [] },
          },
          {
            type: "response.content_part.added",
            item_id: "item-data-url",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: "item-data-url",
            delta: "Looks good",
            logprobs: null,
          },
          {
            type: "response.completed",
            response: {
              incomplete_details: null,
              usage: {
                input_tokens: 1,
                input_tokens_details: null,
                output_tokens: 1,
                output_tokens_details: null,
              },
              service_tier: null,
            },
          },
        ]
        const request = waitRequest("/responses", createEventResponse(chunks, true))
        const image = `data:image/png;base64,${Buffer.from(
          yield* Effect.promise(() =>
            Bun.file(path.join(import.meta.dir, "../tool/fixtures/large-image.png")).arrayBuffer(),
          ),
        ).toString("base64")}`

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.openai, ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-data-url")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-data-url"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make("openai"), modelID: resolved.id },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Describe this image" },
                { type: "file", mediaType: "image/png", filename: "large-image.png", data: image },
              ],
            },
          ] as ModelMessage[],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        expect(capture.url.pathname.endsWith("/responses")).toBe(true)
      }),
    { config: () => openAIConfig(loadFixture("openai", "gpt-5.2").model, `${state.server!.url.origin}/v1`) },
  )

  const minimaxFixture = { providerID: "minimax", modelID: "MiniMax-M2.5" }
  it.instance(
    "sends messages API payload for Anthropic Compatible models",
    () =>
      Effect.gen(function* () {
        const model = loadFixture(minimaxFixture.providerID, minimaxFixture.modelID).model

        const chunks = [
          {
            type: "message_start",
            message: {
              id: "msg-1",
              model: model.id,
              usage: {
                input_tokens: 3,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
              },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null, container: null },
            usage: {
              input_tokens: 3,
              output_tokens: 2,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
            },
          },
          { type: "message_stop" },
        ]
        const request = waitRequest("/messages", createEventResponse(chunks))

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(minimaxFixture.providerID),
          ModelV2.ID.make(model.id),
        )
        const sessionID = SessionID.make("session-test-3")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
          temperature: 0.4,
          topP: 0.9,
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-3"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make("minimax"), modelID: ModelV2.ID.make("MiniMax-M2.5") },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [{ role: "user", content: "Hello" }],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const body = capture.body

        expect(capture.url.pathname.endsWith("/messages")).toBe(true)
        expect(body.model).toBe(resolved.api.id)
        expect(body.max_tokens).toBe(ProviderTransform.maxOutputTokens(resolved))
        expect(body.temperature).toBe(0.4)
        expect(body.top_p).toBe(0.9)
      }),
    {
      config: () => ({
        enabled_providers: [minimaxFixture.providerID],
        provider: {
          [minimaxFixture.providerID]: {
            options: { apiKey: "test-anthropic-key", baseURL: `${state.server!.url.origin}/v1` },
          },
        },
      }),
    },
  )

  it.instance(
    "sends anthropic tool_use blocks with tool_result immediately after them",
    () =>
      Effect.gen(function* () {
        const model = loadFixture("anthropic", "claude-opus-4-6").model
        const chunks = [
          {
            type: "message_start",
            message: {
              id: "msg-tool-order",
              model: model.id,
              usage: {
                input_tokens: 3,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
              },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "ok" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null, container: null },
            usage: {
              input_tokens: 3,
              output_tokens: 2,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
            },
          },
          { type: "message_stop" },
        ]
        const request = waitRequest("/messages", createEventResponse(chunks))

        const resolved = yield* Provider.use.getModel(ProviderV2.ID.make("anthropic"), ModelV2.ID.make(model.id))
        const sessionID = SessionID.make("session-test-anthropic-tools")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } satisfies Agent.Info
        const user = {
          id: MessageID.make("msg_user-anthropic-tools"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make("anthropic"), modelID: resolved.id, variant: "max" },
        } satisfies SessionV1.User

        const input = [
          {
            info: {
              id: "msg_user",
              sessionID,
              role: "user",
              time: { created: 1 },
              agent: "gentleman",
              model: { providerID: "anthropic", modelID: "claude-opus-4-6", variant: "max" },
            },
            parts: [
              {
                id: "p_user",
                sessionID,
                messageID: "msg_user",
                type: "text",
                text: "Can you check whether there are any PDF files in my home directory?",
              },
            ],
          },
          {
            info: {
              id: "msg_call",
              sessionID,
              parentID: "msg_user",
              role: "assistant",
              mode: "gentleman",
              agent: "gentleman",
              variant: "max",
              path: { cwd: "/root", root: "/" },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: "claude-opus-4-6",
              providerID: "anthropic",
              time: { created: 2, completed: 3 },
              finish: "tool-calls",
            },
            parts: [
              {
                id: "p_step",
                sessionID,
                messageID: "msg_call",
                type: "step-start",
              },
              {
                id: "p_read",
                sessionID,
                messageID: "msg_call",
                type: "tool",
                tool: "read",
                callID: "toolu_01N8mDEzG8DSTs7UPHFtmgCT",
                state: {
                  status: "completed",
                  input: { filePath: "/root" },
                  output: "<path>/root</path>",
                  metadata: {},
                  title: "root",
                  time: { start: 10, end: 11 },
                },
              },
              {
                id: "p_glob",
                sessionID,
                messageID: "msg_call",
                type: "tool",
                tool: "glob",
                callID: "toolu_01APxrADs7VozN8uWzw9WwHr",
                state: {
                  status: "completed",
                  input: { pattern: "**/*.pdf", path: "/root" },
                  output: "No files found",
                  metadata: {},
                  title: "root",
                  time: { start: 12, end: 13 },
                },
              },
              {
                id: "p_text",
                sessionID,
                messageID: "msg_call",
                type: "text",
                text: "I checked your home directory and looked for PDF files.",
                time: { start: 14, end: 15 },
              },
            ],
          },
        ] as any[]

        const modelMessages = yield* Effect.promise(() => MessageV2.toModelMessages(input as any, resolved))
        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: [],
          messages: modelMessages,
          tools: {
            read: tool({
              description: "Stub read tool",
              inputSchema: z.object({ filePath: z.string() }),
              execute: async () => ({ output: "stub" }),
            }),
            glob: tool({
              description: "Stub glob tool",
              inputSchema: z.object({ pattern: z.string(), path: z.string().optional() }),
              execute: async () => ({ output: "stub" }),
            }),
          },
        })

        const capture = yield* Effect.promise(() => request)
        const body = capture.body

        expect(capture.url.pathname.endsWith("/messages")).toBe(true)
        const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
        expect(messages[0]?.role).toBe("user")
        expect(messages[0]?.content[0]).toMatchObject({
          type: "text",
          text: "Can you check whether there are any PDF files in my home directory?",
        })
        expect(messages.some((message) => message.content.some((part) => "cache_control" in part))).toBe(true)
        const toolUseIndex = messages.findIndex((message) => message.content.some((part) => part.type === "tool_use"))
        expect(toolUseIndex).toBeGreaterThan(0)
        expect(messages[toolUseIndex].role).toBe("assistant")
        expect(messages[toolUseIndex].content.filter((part) => part.type === "tool_use")).toMatchObject([
          {
            type: "tool_use",
            id: "toolu_01N8mDEzG8DSTs7UPHFtmgCT",
            name: "read",
            input: { filePath: "/root" },
          },
          {
            type: "tool_use",
            id: "toolu_01APxrADs7VozN8uWzw9WwHr",
            name: "glob",
            input: { pattern: "**/*.pdf", path: "/root" },
          },
        ])
        expect(messages[toolUseIndex + 1]).toMatchObject({
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_01N8mDEzG8DSTs7UPHFtmgCT", content: "<path>/root</path>" },
            { type: "tool_result", tool_use_id: "toolu_01APxrADs7VozN8uWzw9WwHr", content: "No files found" },
          ],
        })
      }),
    {
      config: () => {
        const model = loadFixture("anthropic", "claude-opus-4-6").model
        return {
          enabled_providers: ["anthropic"],
          provider: {
            anthropic: {
              name: "Anthropic",
              env: ["ANTHROPIC_API_KEY"],
              npm: "@ai-sdk/anthropic",
              api: "https://api.anthropic.com/v1",
              models: { [model.id]: configModel(model) as ConfigModel },
              options: { apiKey: "test-anthropic-key", baseURL: `${state.server!.url.origin}/v1` },
            },
          },
        }
      },
    },
  )

  const geminiFixture = { providerID: "google", modelID: "gemini-2.5-flash" }
  it.instance(
    "sends Google API payload for Gemini models",
    () =>
      Effect.gen(function* () {
        const model = loadFixture(geminiFixture.providerID, geminiFixture.modelID).model
        const pathSuffix = `/v1beta/models/${model.id}:streamGenerateContent`

        const chunks = [
          {
            candidates: [{ content: { parts: [{ text: "Hello" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          },
        ]
        const request = waitRequest(pathSuffix, createEventResponse(chunks))

        const resolved = yield* Provider.use.getModel(
          ProviderV2.ID.make(geminiFixture.providerID),
          ModelV2.ID.make(model.id),
        )
        const sessionID = SessionID.make("session-test-4")
        const agent = {
          name: "test",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
          temperature: 0.3,
          topP: 0.8,
        } satisfies Agent.Info

        const user = {
          id: MessageID.make("msg_user-4"),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: ProviderV2.ID.make(geminiFixture.providerID), modelID: resolved.id },
        } satisfies SessionV1.User

        yield* drain({
          user,
          sessionID,
          model: resolved,
          agent,
          system: ["You are a helpful assistant."],
          messages: [
            { role: "user", content: "Hello" },
            { role: "assistant", content: [{ type: "reasoning", text: "" }] },
          ],
          tools: {},
        })

        const capture = yield* Effect.promise(() => request)
        const body = capture.body
        const config = body.generationConfig as
          | { temperature?: number; topP?: number; maxOutputTokens?: number }
          | undefined

        expect(capture.url.pathname).toBe(pathSuffix)
        expect(body.contents).toEqual([{ role: "user", parts: [{ text: "Hello" }] }])
        expect(config?.temperature).toBe(0.3)
        expect(config?.topP).toBe(0.8)
        expect(config?.maxOutputTokens).toBe(ProviderTransform.maxOutputTokens(resolved))
      }),
    {
      config: () => ({
        enabled_providers: [geminiFixture.providerID],
        provider: {
          [geminiFixture.providerID]: {
            options: { apiKey: "test-google-key", baseURL: `${state.server!.url.origin}/v1beta` },
          },
        },
      }),
    },
  )
})
