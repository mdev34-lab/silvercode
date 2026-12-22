/** FreeAI's routed catalog is fetched with the same key used for chat. */
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { isRecord } from "@/util/record"
import type { Info, Model } from "./provider"

export const FREEAI_PROVIDER_ID = "freeai"
export const FREEAI_BASE_URL = "https://www.freeai.com/api/v1"
export const FREEAI_ENV = "FREEAI_API_KEY"

export function providerInfo(): Info {
  return {
    id: ProviderV2.ID.make(FREEAI_PROVIDER_ID),
    name: "FreeAI",
    source: "custom",
    env: [FREEAI_ENV],
    options: {},
    models: {},
  }
}

export function normalizeOptions(options: Record<string, unknown> | undefined) {
  if (!options) return undefined
  const { apiKey, baseURL, ...rest } = options
  return {
    ...rest,
    ...(typeof apiKey === "string" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    ...(typeof baseURL === "string" && baseURL.trim() ? { baseURL: baseURL.trim() } : {}),
  }
}

const nonChatKinds = new Set([
  "embedding",
  "embeddings",
  "image",
  "image-generation",
  "audio",
  "speech",
  "transcription",
  "video",
  "rerank",
  "moderation",
])

export function parseModelList(body: unknown, official = true): Record<string, Model> {
  if (!isRecord(body) || !Array.isArray(body.data)) return {}
  const models: Record<string, Model> = Object.create(null)
  for (const item of body.data) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue
    const id = item.id
    const capabilities = isRecord(item.capabilities) ? item.capabilities : {}
    if (
      [item.type, item.category, item.task].some(
        (value) => typeof value === "string" && nonChatKinds.has(value.trim().toLowerCase()),
      )
    )
      continue
    const flags = Array.isArray(item.capabilities) ? item.capabilities : []
    const parameters = Array.isArray(item.supported_parameters) ? item.supported_parameters : []
    const supports = (declared: unknown, ...signals: boolean[]) =>
      typeof declared === "boolean" ? declared : signals.some(Boolean)
    const positive = (...values: unknown[]) =>
      values.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
    const name = [item.name, item.display_name, item.title, item.label].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    )
    const input = Array.isArray(item.input_modalities) ? item.input_modalities : []
    const output = Array.isArray(item.output_modalities) ? item.output_modalities : []
    models[id] = {
      id: ModelV2.ID.make(id),
      providerID: ProviderV2.ID.make(FREEAI_PROVIDER_ID),
      name: name ?? id,
      family: typeof item.family === "string" ? item.family : "",
      metadata: item,
      ...(official && item.free === true ? { catalogFree: true } : {}),
      api: { id, url: FREEAI_BASE_URL, npm: "@ai-sdk/openai-compatible" },
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: {
        context: positive(item.context_length, item.context_window, item.max_context_length) ?? 0,
        output: positive(item.max_output_tokens, item.max_completion_tokens) ?? 0,
      },
      capabilities: {
        temperature: supports(capabilities.temperature ?? item.temperature, parameters.includes("temperature")),
        reasoning: supports(
          capabilities.reasoning ?? item.reasoning,
          flags.includes("reasoning"),
          parameters.includes("reasoning"),
        ),
        attachment: input.includes("image"),
        toolcall: supports(
          capabilities.tool_call ?? item.tool_call ?? item.tools,
          flags.includes("tool_calling"),
          flags.includes("tools"),
          parameters.includes("tools"),
        ),
        input: {
          text: input.includes("text"),
          image: input.includes("image"),
          audio: input.includes("audio"),
          video: input.includes("video"),
          pdf: input.includes("pdf"),
        },
        output: {
          text: output.includes("text"),
          image: output.includes("image"),
          audio: output.includes("audio"),
          video: output.includes("video"),
          pdf: output.includes("pdf"),
        },
        interleaved: false,
      },
      release_date: typeof item.release_date === "string" ? item.release_date : "",
      variants: {},
    }
  }
  return models
}

export async function discoverModels(
  apiKey: string | undefined,
  baseURL = FREEAI_BASE_URL,
): Promise<Record<string, Model>> {
  if (!apiKey) return {}
  const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)
  if (!response?.ok) return {}
  return parseModelList(await response.json().catch(() => undefined), baseURL.replace(/\/+$/, "") === FREEAI_BASE_URL)
}
