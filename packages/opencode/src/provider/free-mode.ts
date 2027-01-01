const OPENROUTER = "https://openrouter.ai/api/v1"

// A free variant is a distinct catalog ID, not an alias, a router or a paid
// route with a temporary zero price. Only reviewed coding models are admitted.
// https://openrouter.ai/docs/guides/routing/model-variants/free
const coding = [
  "z-ai/glm-5.3:free", // https://openrouter.ai/z-ai/glm-5.3:free
  "prime-intellect/intellect-4:free", // https://www.primeintellect.ai/blog/intellect-4
  "recursive/flint-v1.1:free", // https://huggingface.co/RecursiveSI/flint-v1.1
] as const satisfies readonly `${string}/${string}:free`[]
export type RouteID = (typeof coding)[number]
const endpointTags = {
  "z-ai/glm-5.3:free": "decart/fp4",
  "prime-intellect/intellect-4:free": "primeintellect/mxfp8",
  "recursive/flint-v1.1:free": "recursive/bf16",
} as const satisfies Record<RouteID, string>
export type Route = { id: RouteID; context: number; output: number }

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.fromEntries(Object.entries(value))
}

export function zero(value: unknown) {
  return value === 0 || (typeof value === "string" && /^0(?:\.0+)?(?:e[+-]?\d+)?$/i.test(value))
}

function isApprovedFreeVariant(id: unknown): id is RouteID {
  return (
    typeof id === "string" &&
    /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*:free$/.test(id) &&
    coding.some((known) => known === id)
  )
}

export function eligibility(catalog: unknown): Route[] {
  const models = object(catalog)?.data
  if (!Array.isArray(models)) return []
  return coding.flatMap((id) => {
    // An ambiguous duplicate is not proof of a free route.
    const matching = models.map(object).filter((item) => item?.id === id)
    const model = matching.length === 1 ? matching[0] : undefined
    if (!model || !isApprovedFreeVariant(model.id) || model.alias_target != null || model.is_alias === true) return []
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
  constructor(message = "No eligible free model is available. No inference request sent.", options?: ErrorOptions) {
    super(message, options)
    this.name = "FreeModeNoRouteError"
  }
}

export async function metadata(
  url: string,
  fetcher: typeof fetch,
  key?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(4000)
  const response = await fetcher(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: key ? { Accept: "application/json", Authorization: `Bearer ${key}` } : { Accept: "application/json" },
  })
  if (!response.ok) throw new NoRouteError()
  return response.json()
}

export function matchEndpoint(route: Route, details: unknown): Route | undefined {
  const model = object(object(details)?.data)
  if (
    !isApprovedFreeVariant(route.id) ||
    model?.id !== route.id ||
    model.alias_target != null ||
    model.is_alias === true ||
    !Array.isArray(model.endpoints)
  )
    return
  const endpoints = model.endpoints.map(object)
  const tag = endpointTags[route.id]
  // OpenRouter matches `only` on slash-delimited prefixes. Refuse missing tags,
  // duplicate records and all descendants, even if the reviewed tag is listed.
  if (
    !endpoints.every(
      (item) => typeof item?.tag === "string" && /^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i.test(item.tag),
    )
  )
    return
  const matches = endpoints.filter((item) => {
    const slug = String(item?.tag).toLowerCase()
    return slug === tag || slug.startsWith(`${tag}/`)
  })
  const item = matches.length === 1 ? matches[0] : undefined
  if (item?.tag !== tag || item.model_id !== route.id || item.status !== 0 || item.service_tier !== null) return
  const price = object(item.pricing)
  if (!price || !zero(price.prompt) || !zero(price.completion) || !Object.values(price).every(zero)) return
  if (
    !Array.isArray(item.supported_parameters) ||
    !item.supported_parameters.includes("tools") ||
    object(item.supports_tool_choice)?.auto !== true
  )
    return
  const context = item.context_length
  const output = item.max_completion_tokens
  if (
    typeof context !== "number" ||
    !Number.isSafeInteger(context) ||
    context < 64000 ||
    typeof output !== "number" ||
    !Number.isSafeInteger(output) ||
    output < 4096 ||
    output >= context
  )
    return
  return { id: route.id, context: Math.min(route.context, context), output: Math.min(route.output, output) }
}

export async function verifyEndpoint(route: Route, fetcher: typeof fetch, key?: string, signal?: AbortSignal) {
  try {
    return matchEndpoint(route, await metadata(`${OPENROUTER}/models/${route.id}/endpoints`, fetcher, key, signal))
  } catch {
    return undefined
  }
}

export async function discover(fetcher: typeof fetch = fetch): Promise<Route[]> {
  const routes = eligibility(await metadata(`${OPENROUTER}/models?max_price=0`, fetcher))
  const verified = await Promise.all(routes.map((route) => verifyEndpoint(route, fetcher)))
  return verified.filter((route) => route !== undefined)
}

// A full page is not proof that all credentials are disabled. Require the
// provider's count and unique IDs to cover the entire list, within a small
// read budget; abort rather than infer on incomplete or inconsistent data.
async function verifyBYOK(workspace: string, fetcher: typeof fetch, key: string, signal: AbortSignal) {
  const limit = 100
  const maxPages = 5
  const ids = new Set<string>()
  let total: number | undefined
  for (let offset = 0; offset < limit * maxPages; offset += limit) {
    const query = new URLSearchParams({ workspace_id: workspace, limit: String(limit), offset: String(offset) })
    const page = object(await metadata(`${OPENROUTER}/byok?${query}`, fetcher, key, signal))
    const count = page?.total_count
    const credentials = page?.data
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > limit * maxPages ||
      (total !== undefined && count !== total) ||
      !Array.isArray(credentials) ||
      credentials.length !== Math.min(limit, count - offset)
    )
      return false
    total = count
    for (const value of credentials) {
      const item = object(value)
      if (!item || item.disabled !== true || typeof item.id !== "string" || item.id.length === 0 || ids.has(item.id))
        return false
      ids.add(item.id)
    }
    if (ids.size === total) return true
  }
  return false
}

/** Catalog/price checks alone do not constrain BYOK, shadow copies, or private endpoints. */
export async function verifyAccount(
  inferenceKey: string,
  policyKey: string | undefined,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  if (!policyKey || policyKey === inferenceKey) return false
  try {
    const budget = AbortSignal.timeout(8000)
    const combined = signal ? AbortSignal.any([signal, budget]) : budget
    const key = object(object(await metadata(`${OPENROUTER}/key`, fetcher, inferenceKey, combined))?.data)
    if (
      !key ||
      key.is_management_key !== false ||
      key.is_provisioning_key !== false ||
      typeof key.workspace_id !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key.workspace_id)
    )
      return false
    const workspace = new URLSearchParams({ workspace_id: key.workspace_id })
    const [byok, shadow, privateEndpoints] = await Promise.all([
      verifyBYOK(key.workspace_id, fetcher, policyKey, combined),
      metadata(`${OPENROUTER}/routing/shadow-rules?${workspace}`, fetcher, policyKey, combined),
      metadata(`${OPENROUTER}/private-endpoints`, fetcher, policyKey, combined),
    ])
    const rules = object(shadow)?.data
    const deployments = object(privateEndpoints)?.data
    return (
      byok &&
      Array.isArray(rules) &&
      rules.every((item) => object(item)?.enabled === false) &&
      Array.isArray(deployments) &&
      deployments.length === 0
    )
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

export function checkedBody(body: unknown, modelID: string) {
  const input = object(body)
  if (!input || input.model !== modelID) throw new NoRouteError()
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
  return payload
}

export function safeBody(body: unknown, route: Route): string {
  if (!isApprovedFreeVariant(route.id)) throw new NoRouteError()
  return JSON.stringify({
    ...checkedBody(body, route.id),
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
