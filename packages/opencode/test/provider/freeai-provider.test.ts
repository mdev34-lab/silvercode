import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Effect } from "effect"
import { generateText, streamText } from "ai"
import { Provider } from "../../src/provider/provider"
import { discoverModels, parseModelList } from "../../src/provider/freeai"
import { testEffect } from "../lib/effect"
import { reloadInstance, TestInstance } from "../fixture/fixture"

const FREEAI = ProviderV2.ID.make("freeai")
const it = testEffect(LayerNode.compile(Provider.node))
const catalog = [
  { id: "auto/coding:free", name: "Auto: coding" },
  { id: "auto/chat:free", name: "Auto: fast" },
  { id: "auto/reasoning:free", name: "Auto: reasoning", capabilities: { reasoning: true } },
  {
    id: "org/model-v1:free",
    name: "Named model",
    context_length: 4096,
    tool_call: true,
    owned_by: "vendor",
    category: "coding",
  },
]
const requests: { model: string; stream: boolean }[] = []
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.headers.get("authorization") !== "Bearer test-key") return new Response("unauthorized", { status: 401 })
    const path = new URL(request.url).pathname
    if (request.method === "GET" && path === "/api/v1/models") return Response.json({ object: "list", data: catalog })
    if (request.method !== "POST" || path !== "/api/v1/chat/completions")
      return new Response("not found", { status: 404 })
    const body = (await request.json()) as { model: string; stream?: boolean }
    if (!catalog.some((model) => model.id === body.model)) return new Response("bad model", { status: 400 })
    requests.push({ model: body.model, stream: !!body.stream })
    if (body.stream) {
      const chunks = [
        {
          id: "id",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
        },
        {
          id: "id",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    return Response.json({
      id: "id",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  },
})
const baseURL = `http://localhost:${server.port}/api/v1`
const config = { provider: { freeai: { options: { baseURL, apiKey: "test-key" } } } }

it.instance(
  "discovers and routes different exact model IDs through the provider SDK",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const models = (yield* provider.list())[FREEAI].models
      expect(Object.keys(models).sort()).toEqual(catalog.map((item) => item.id).sort())
      expect(models["org/model-v1:free"].name).toBe("Named model")
      expect(models["org/model-v1:free"].metadata).toMatchObject({ owned_by: "vendor", category: "coding" })
      expect(models["org/model-v1:free"].limit.context).toBe(4096)
      expect(models["org/model-v1:free"].capabilities.toolcall).toBe(true)
      expect(models["auto/reasoning:free"].capabilities.reasoning).toBe(true)
      expect(Object.values(models).every((model) => model.cost.input === 0 && model.cost.output === 0)).toBe(true)
      const coding = yield* provider.getModel(FREEAI, ModelV2.ID.make("auto/coding:free"))
      const named = yield* provider.getModel(FREEAI, ModelV2.ID.make("org/model-v1:free"))
      const first = yield* provider.getLanguage(coding)
      const second = yield* provider.getLanguage(named)
      const generated = yield* Effect.promise(() => generateText({ model: first, prompt: "hi" }))
      expect(generated.text).toBe("hello")
      const streamed = yield* Effect.promise(async () => streamText({ model: second, prompt: "hi" }).text)
      expect(streamed).toBe("hello")
      expect(requests).toEqual([
        { model: "auto/coding:free", stream: false },
        { model: "org/model-v1:free", stream: true },
      ])
    }),
  { config },
)

it.instance(
  "disabled provider is not loaded",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      expect((yield* provider.list())[FREEAI]).toBeUndefined()
    }),
  { config: { ...config, disabled_providers: ["freeai"] } },
)

it.effect("uses only the official catalog's explicit Free flag for the badge", () =>
  Effect.sync(() => {
    const data = [{ ...catalog[0]!, free: true }, { ...catalog[1]!, free: false }, catalog[2]!]
    const models = parseModelList({ data })
    expect(models["auto/coding:free"].catalogFree).toBe(true)
    expect(models["auto/chat:free"].catalogFree).toBeUndefined()
    expect(models["auto/reasoning:free"].catalogFree).toBeUndefined()
    expect(parseModelList({ data }, false)["auto/coding:free"].catalogFree).toBeUndefined()
  }),
)

it.effect("discovery refreshes without a hardcoded model", () =>
  Effect.gen(function* () {
    const first = yield* Effect.promise(() => discoverModels("test-key", baseURL))
    expect(first["org/model-v1:free"]).toBeDefined()
    const removed = catalog.pop()!
    catalog.push({ id: "new/model:free", name: "New" })
    try {
      const second = yield* Effect.promise(() => discoverModels("test-key", baseURL))
      expect(second[removed.id]).toBeUndefined()
      expect(second["new/model:free"]).toBeDefined()
    } finally {
      catalog.pop()
      catalog.push(removed)
    }
    expect(yield* Effect.promise(() => discoverModels("wrong", baseURL))).toEqual({})
  }),
)

function withEnv<A, E, R>(key: string, value: string, effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env[key]
      process.env[key] = value
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }),
  )
}

// A blank config key must not override environment or stored auth on either request.
const baseConfig = { provider: { freeai: { options: { baseURL: ` ${baseURL} `, apiKey: "  " } } } }

it.instance(
  "loads the environment key for discovery and chat",
  () =>
    withEnv(
      "FREEAI_API_KEY",
      "test-key",
      Effect.gen(function* () {
        const provider = yield* Provider.Service
        const info = (yield* provider.list())[FREEAI]
        expect(info.models["auto/chat:free"]).toBeDefined()
        const language = yield* provider.getLanguage(info.models["auto/chat:free"])
        expect((yield* Effect.promise(() => generateText({ model: language, prompt: "hi" }))).text).toBe("hello")
      }),
    ),
  { config: baseConfig },
)

it.instance(
  "loads stored auth for discovery and chat",
  () =>
    withEnv(
      "OPENCODE_AUTH_CONTENT",
      JSON.stringify({ freeai: { type: "api", key: "test-key" } }),
      Effect.gen(function* () {
        const provider = yield* Provider.Service
        const info = (yield* provider.list())[FREEAI]
        expect(info.models["auto/chat:free"]).toBeDefined()
        const language = yield* provider.getLanguage(info.models["auto/chat:free"])
        expect((yield* Effect.promise(() => generateText({ model: language, prompt: "hi" }))).text).toBe("hello")
      }),
    ),
  { config: baseConfig },
)

it.instance(
  "merges user model configuration without duplicate IDs",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const models = (yield* provider.list())[FREEAI].models
      expect(Object.keys(models).filter((id) => id === "auto/coding:free")).toHaveLength(1)
      expect(models["auto/coding:free"].name).toBe("My coding route")
      expect(models["auto/chat:free"]).toBeDefined()
    }),
  {
    config: {
      provider: {
        freeai: {
          options: { baseURL, apiKey: "test-key" },
          models: { "auto/coding:free": { name: "My coding route" } },
        },
      },
    },
  },
)

it.instance(
  "refreshes the provider catalog on instance reload",
  () =>
    Effect.gen(function* () {
      const provider = yield* Provider.Service
      const directory = (yield* TestInstance).directory
      expect((yield* provider.list())[FREEAI].models["org/model-v1:free"]).toBeDefined()
      const removed = catalog.pop()!
      catalog.push({ id: "new/model:free", name: "New" })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          catalog.pop()
          catalog.push(removed)
        }),
      )
      yield* reloadInstance({ directory })
      const models = (yield* provider.list())[FREEAI].models
      expect(models[removed.id]).toBeUndefined()
      expect(models["new/model:free"]).toBeDefined()
    }),
  { config },
)

it.effect("keeps exact IDs and raw metadata without guessing capabilities or token limits", () =>
  Effect.sync(() => {
    const item = {
      id: "Namespace/Model:free/v1",
      display_name: "Exact name",
      owned_by: "Vendor",
      category: "fast",
      custom: { tier: "free" },
    }
    const models = parseModelList({
      data: [item, item, { id: "" }, { id: "   " }, { id: "vendor/non-chat", type: "embedding" }, null],
    })
    expect(Object.keys(models)).toEqual([item.id])
    const model = models[item.id]
    expect(model.api.id).toBe(item.id)
    expect(model.name).toBe("Exact name")
    expect(model.metadata).toEqual(item)
    expect(model.limit).toEqual({ context: 0, output: 0 })
    expect(model.capabilities.reasoning).toBe(false)
    expect(model.capabilities.toolcall).toBe(false)
    expect(model.capabilities.input.text).toBe(false)
    expect(model.capabilities.output.text).toBe(false)
    expect(model.capabilities.input.image).toBe(false)
    expect(Object.keys(parseModelList({ bad: [] }))).toEqual([])
  }),
)

it.effect("maps explicit capability signals while respecting explicit false values", () =>
  Effect.sync(() => {
    const models = parseModelList({
      data: [
        { id: "tools", tools: true, input_modalities: ["text", "image"], output_modalities: ["text"] },
        { id: "flags", capabilities: ["tool_calling", "reasoning"], supported_parameters: ["temperature"] },
        { id: "params", supported_parameters: ["tools"], reasoning: false },
        { id: "disabled", tool_call: false, supported_parameters: ["tools"] },
      ],
    })
    expect(models.tools.capabilities).toMatchObject({
      toolcall: true,
      attachment: true,
      input: { text: true, image: true },
      output: { text: true },
    })
    expect(models.flags.capabilities).toMatchObject({ toolcall: true, temperature: true, reasoning: true })
    expect(models.params.capabilities).toMatchObject({ toolcall: true, reasoning: false })
    expect(models.disabled.capabilities.toolcall).toBe(false)
  }),
)
