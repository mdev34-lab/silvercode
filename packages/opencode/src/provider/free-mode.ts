const OPENROUTER = "https://openrouter.ai/api/v1"

// Each entry is an exact versioned route with affirmative coding-agent and tool-use evidence.
// https://openrouter.ai/z-ai/glm-5.3:free
// https://openrouter.ai/recursive/flint-v1.1:free
const coding = ["z-ai/glm-5.3:free", "recursive/flint-v1.1:free"] as const
export type RouteID = (typeof coding)[number]
const endpointTags = {
  "z-ai/glm-5.3:free": "decart/fp4",
  "recursive/flint-v1.1:free": "recursive/bf16",
} as const satisfies Record<RouteID, string>
export type Route = { id: RouteID; context: number; output: number }

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.fromEntries(Object.entries(value))
}

function zero(value: unknown) {
  return value === 0 || (typeof value === "string" && /^0(?:\.0+)?(?:e[+-]?\d+)?$/i.test(value))
}

export function eligibility(catalog: unknown): Route[] {
  const models = object(catalog)?.data
  if (!Array.isArray(models)) return []
  return coding.flatMap((id) => {
    // An ambiguous duplicate is not proof of a free route.
    const matching = models.map(object).filter((item) => item?.id === id)
    const model = matching.length === 1 ? matching[0] : undefined
    if (!model) return []
    const price = object(model.pricing)
    if (!price || !zero(price.prompt) || !zero(price.completion) || !Object.values(price).every(zero)) return []
    const parameters = model.supported_parameters
    if (!Array.isArray(parameters) || !parameters.includes("tools")) return []
    const architecture = object(model.architecture)
    const input = architecture?.input_modalities
    const output = architecture?.output_modalities
    if (!Array.isArray(input) || !input.includes("text") || !Array.isArray(output) || !output.includes("text"))
      return []
    const context = model.context_length
    const max = object(model.top_provider)?.max_completion_tokens
    if (typeof context !== "number" || !Number.isSafeInteger(context) || context < 64000) return []
    if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 4096 || max >= context) return []
    return [{ id, context, output: max }]
  })
}

export class NoRouteError extends Error {
  constructor(message = "No eligible free model is available. No inference request sent.") {
    super(message)
    this.name = "FreeModeNoRouteError"
  }
}

async function metadata(url: string, fetcher: typeof fetch, key?: string, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(4000)
  const response = await fetcher(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: key ? { Accept: "application/json", Authorization: `Bearer ${key}` } : { Accept: "application/json" },
  })
  if (!response.ok) throw new NoRouteError()
  return response.json()
}

export function endpointMatches(route: Route, details: unknown) {
  const model = object(object(details)?.data)
  if (model?.id !== route.id || !Array.isArray(model.endpoints)) return false
  const matches = model.endpoints.map(object).filter((item) => item?.tag === endpointTags[route.id])
  const item = matches.length === 1 ? matches[0] : undefined
  const price = object(item?.pricing)
  return (
    item?.model_id === route.id &&
    item.status === 0 &&
    item.service_tier === null &&
    Array.isArray(item.supported_parameters) &&
    item.supported_parameters.includes("tools") &&
    !!price &&
    zero(price.prompt) &&
    zero(price.completion) &&
    Object.values(price).every(zero)
  )
}

export async function discover(fetcher: typeof fetch = fetch): Promise<Route[]> {
  const routes = eligibility(await metadata(`${OPENROUTER}/models`, fetcher))
  const verified = await Promise.all(
    routes.map(async (route) => {
      try {
        return endpointMatches(route, await metadata(`${OPENROUTER}/models/${route.id}/endpoints`, fetcher))
          ? route
          : undefined
      } catch {
        return undefined
      }
    }),
  )
  return verified.filter((route) => route !== undefined)
}

/** A catalog/price cap alone does not constrain upstream BYOK or workspace shadow writes. */
export async function verifyAccount(
  inferenceKey: string,
  policyKey: string | undefined,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  if (!policyKey || policyKey === inferenceKey) return false
  try {
    const key = object(object(await metadata(`${OPENROUTER}/key`, fetcher, inferenceKey, signal))?.data)
    if (
      !key ||
      key.is_management_key !== false ||
      key.is_provisioning_key !== false ||
      typeof key.workspace_id !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key.workspace_id)
    )
      return false
    const workspace = new URLSearchParams({ workspace_id: key.workspace_id })
    const [byok, shadow] = await Promise.all([
      metadata(`${OPENROUTER}/byok?${workspace}&limit=100`, fetcher, policyKey, signal),
      metadata(`${OPENROUTER}/routing/shadow-rules?${workspace}`, fetcher, policyKey, signal),
    ])
    const credentials = object(byok)?.data
    const rules = object(shadow)?.data
    // No active BYOK at all. A full page may conceal more configurations.
    if (
      !Array.isArray(credentials) ||
      credentials.length >= 100 ||
      !credentials.every((item) => object(item)?.disabled === true)
    )
      return false
    return Array.isArray(rules) && rules.every((item) => object(item)?.enabled === false)
  } catch {
    return false
  }
}

// Defense at the final wire boundary. A new/unknown field must be reviewed before
// it can be sent; aliases, model fallbacks, remote tools, plugins and paid service
// tiers cannot be introduced by SDK/model configuration or request plugins.
const supported = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "temperature",
  "top_p",
  "top_k",
  "max_tokens",
  "max_completion_tokens",
  "frequency_penalty",
  "presence_penalty",
  "stop",
  "seed",
  "n",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "reasoning",
  "reasoning_effort",
  "include_reasoning",
  "usage",
])

export function safeBody(body: unknown, route: Route): string {
  const input = object(body)
  if (!input || input.model !== route.id || !coding.includes(route.id)) throw new NoRouteError()
  // Routing is ours, not the SDK's. Strip it rather than forwarding any override.
  const { provider, ...payload } = input
  if (!Object.keys(payload).every((key) => supported.has(key))) throw new NoRouteError()
  if (!Array.isArray(payload.messages) || (payload.n !== undefined && payload.n !== 1)) throw new NoRouteError()
  for (const entry of payload.messages) {
    const message = object(entry)
    if (!message || !["system", "developer", "user", "assistant", "tool"].includes(String(message.role)))
      throw new NoRouteError()
    const content = message.content
    if (typeof content === "string") continue
    if (
      (content === undefined || content === null) &&
      message.role === "assistant" &&
      Array.isArray(message.tool_calls)
    )
      continue
    if (
      !Array.isArray(content) ||
      !content.every((part) => object(part)?.type === "text" && typeof object(part)?.text === "string")
    ) {
      throw new NoRouteError()
    }
  }
  if (
    payload.tools !== undefined &&
    (!Array.isArray(payload.tools) || !payload.tools.every((tool) => object(tool)?.type === "function"))
  ) {
    throw new NoRouteError()
  }
  return JSON.stringify({
    ...payload,
    provider: {
      allow_fallbacks: false,
      require_parameters: true,
      only: [endpointTags[route.id]],
      max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
    },
  })
}

export function completionURL() {
  return `${OPENROUTER}/chat/completions`
}

export * as FreeMode from "./free-mode"
