import { FreeRoute } from "@opencode-ai/core/provider/free-route"
import { FreeMode } from "./free-mode"

// This is the public, non-wallet contract for each exact route, not a label
// inferred from normalized model prices or a configured OpenAI-compatible URL.
const gateways = {
  freeai: {
    id: FreeRoute.freeAICoding,
    base: "https://www.freeai.com/api/v1",
    name: "FreeAI",
    label: "FreeAI Auto Coding",
  },
  kilo: {
    id: FreeRoute.kiloAutoFree,
    base: "https://ai-gateway.kilo.ai/api/v1",
    name: "Kilo Gateway",
    label: "Kilo Auto Free",
  },
} as const
export type Gateway = keyof typeof gateways
export type Route = { provider: Gateway; id: string; context: number; output: number }

export function info(provider: Gateway) {
  return gateways[provider]
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function limit(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min
}

export function match(provider: Gateway, result: unknown): Route | undefined {
  const { id } = info(provider)
  const data = object(result)?.data
  if (!Array.isArray(data)) return
  const matching = data.map(object).filter((item) => item?.id === id)
  const model = matching.length === 1 ? matching[0] : undefined
  if (!model || model.disabled === true || model.status === "deprecated") return
  const context = model.context_length
  if (!limit(context, 64000)) return
  if (provider === "freeai") {
    // FreeAI documents the exact Auto Coding route as accepting text/chat and
    // automatic function tools even when GET /models omits capability fields.
    // It pays for any backup and rejects nonfree models on this exact service.
    if (model.free !== true) return
    const capability = object(model.capabilities)
    if (capability?.tool_call === false || model.tool_call === false || model.tools === false) return
    if (Array.isArray(model.input_modalities) && !model.input_modalities.includes("text")) return
    if (Array.isArray(model.output_modalities) && !model.output_modalities.includes("text")) return
    const advertised = model.max_output_tokens ?? model.max_completion_tokens
    if (advertised !== undefined && !limit(advertised, 4096)) return
    // The auto router's selected models may have different caps. Use a modest
    // cap and reject unsupported requests rather than asking for a paid route.
    return { provider, id, context: Math.min(context, 128000), output: 4096 }
  }
  const prices = object(model.pricing)
  if (
    !prices ||
    !FreeMode.zero(prices.prompt) ||
    !FreeMode.zero(prices.completion) ||
    !Object.values(prices).every(FreeMode.zero)
  )
    return
  if (!Array.isArray(model.supported_parameters) || !model.supported_parameters.includes("tools")) return
  const architecture = object(model.architecture)
  const input = architecture?.input_modalities
  const output = architecture?.output_modalities
  if (!Array.isArray(input) || !input.includes("text") || !Array.isArray(output) || !output.includes("text")) return
  const max = object(model.top_provider)?.max_completion_tokens
  if (!limit(max, 4096) || max >= context) return
  return { provider, id, context, output: max }
}

export async function verify(provider: Gateway, fetcher: typeof fetch, key?: string, signal?: AbortSignal) {
  // Kilo's anonymous interface can only access free models. Never use a Kilo
  // account or organization from config, a key, or a user-scoped BYOK route.
  if ((provider === "freeai" && !key) || (provider === "kilo" && key !== undefined)) return
  try {
    return match(provider, await FreeMode.metadata(`${info(provider).base}/models`, fetcher, key, signal))
  } catch {
    return undefined
  }
}

export function safeBody(body: unknown, route: Route, denyKiloCollection = false) {
  if (route.id !== info(route.provider).id) throw new FreeMode.NoRouteError()
  const payload = FreeMode.checkedBody(body, route.id)
  return JSON.stringify(
    route.provider === "kilo" && denyKiloCollection ? { ...payload, provider: { data_collection: "deny" } } : payload,
  )
}

export * as FreeModeGateways from "./free-mode-gateways"
