import { Effect } from "effect"
import { FreeModePreference } from "@opencode-ai/core/session/free-mode-preference"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { FreeRoute } from "@opencode-ai/core/provider/free-route"
import { FreeModeCooldown } from "./free-mode-cooldown"
import { Database } from "@opencode-ai/core/database/database"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "./provider"
import { OpenCodeZen } from "./opencode-zen"
import { FreeMode } from "./free-mode"
import { FreeModeGateways } from "./free-mode-gateways"
import { FreeModeHistory } from "./free-mode-history"
import { FreeModeRanking } from "./free-mode-ranking"

const openRouterID = ProviderV2.ID.openrouter
const names: Record<FreeMode.RouteID, string> = {
  "z-ai/glm-5.3:free": "GLM 5.3",
  "prime-intellect/intellect-4:free": "INTELLECT-4",
  "recursive/flint-v1.1:free": "Flint 1.1",
}
const endpoint = "https://openrouter.ai/api/v1"
const cooldowns = new Map<string, Map<string, number>>()
const catalogTTL = 30_000
let cached: { at: number; load: Promise<FreeMode.Route[]> } | undefined

function source() {
  if (cached && Date.now() - cached.at < catalogTTL) return cached.load
  const load = FreeMode.discover().catch(() => [])
  cached = { at: Date.now(), load }
  return load
}

export const settings = Effect.flatMap(InstanceState.directory, (directory) =>
  Effect.tryPromise(() => FreeModePreference.get(directory)),
)

export const set = Effect.fn("FreeModeRuntime.set")(function* (enabled: boolean, pins: string[]) {
  const directory = yield* InstanceState.directory
  yield* Effect.tryPromise({
    try: () => FreeModePreference.set(directory, enabled, pins),
    catch: (error) =>
      error instanceof FreeModePreference.Busy
        ? error
        : new Error("Could not write the Free Mode setting", { cause: error }),
  })
})

export const manualLease = Effect.fn("FreeModeRuntime.manualLease")(function* (cancel?: () => void) {
  const directory = yield* InstanceState.directory
  return yield* Effect.acquireRelease(
    Effect.try({ try: () => FreeModePreference.enterManual(directory), catch: (error) => error }),
    (release) =>
      Effect.sync(() => {
        if (!release) return
        try {
          cancel?.()
        } finally {
          release()
        }
      }),
  )
})

const openRouterAccount = Effect.fnUntraced(
  function* (item: Provider.Info | undefined, auth: Auth.Interface) {
    if (!item) return
    const base = item.options.baseURL
    if ((base !== undefined && base !== endpoint) || item.options.fetch !== undefined) return
    const stored = yield* auth.get(openRouterID)
    const key =
      typeof item.options.apiKey === "string"
        ? item.options.apiKey
        : (item.key ?? (stored?.type === "api" ? stored.key : undefined))
    if (!key || !key.trim()) return
    const policy = process.env.OPENROUTER_FREE_MODE_POLICY_KEY?.trim()
    if (!policy) return
    return { item, key: key.trim(), policy }
  },
  Effect.catchTag("AuthError", () =>
    Effect.logWarning("Could not read OpenRouter credentials for Free Mode; no OpenRouter routes available.").pipe(
      Effect.as(undefined),
    ),
  ),
)

type OpenRouterEntry = {
  provider: "openrouter"
  route: FreeMode.Route
  item: Provider.Info
  key: string
  policy: string
}
type GatewayEntry = {
  provider: FreeModeGateways.Gateway
  route: FreeModeGateways.Route
  item: Provider.Info
  key?: string
}
type OpenCodeZenEntry = {
  provider: "opencode"
  route: { id: string; name: string; context: number; output: number; catalogFree: true }
  item: Provider.Info
  baseURL: string
}
type Entry = OpenRouterEntry | GatewayEntry | OpenCodeZenEntry

const zenBaseURL = "https://opencode.ai/zen/v1"

function providerWithEffectiveModel(item: Provider.Info | undefined, id: string) {
  // Provider.list() has already applied the user's allow/block lists and
  // excluded disabled entries. A fresh vendor catalog can remove eligibility,
  // but it must never reintroduce a model that local policy removed.
  return item && Object.hasOwn(item.models, id) && item.models[id]?.api.id === id ? item : undefined
}

function readOpenCodeZen(provider: Provider.Info | undefined): OpenCodeZenEntry[] {
  if (!provider) return []
  const configuredBase = provider.options.baseURL
  if (
    (configuredBase !== undefined &&
      (typeof configuredBase !== "string" || configuredBase.replace(/\/+$/, "") !== zenBaseURL)) ||
    typeof provider.options.fetch !== "function"
  )
    return []
  return Object.values(provider.models).flatMap((model) => {
    if (
      !providerWithEffectiveModel(provider, model.id) ||
      model.api.url.replace(/\/+$/, "") !== zenBaseURL ||
      model.api.npm !== "@ai-sdk/openai-compatible" ||
      model.catalogFree !== true ||
      !OpenCodeZen.zeroCost(model.cost) ||
      model.status !== "active" ||
      !model.capabilities.toolcall ||
      !model.capabilities.input.text ||
      !model.capabilities.output.text
    )
      return []
    const context = model.limit.context
    const output = model.limit.output
    if (
      !Number.isSafeInteger(context) ||
      context < 64000 ||
      !Number.isSafeInteger(output) ||
      output < 4096 ||
      output >= context
    )
      return []
    return [
      {
        provider: "opencode" as const,
        route: { id: model.api.id, name: model.name, context, output, catalogFree: true },
        item: provider,
        baseURL: zenBaseURL,
      },
    ]
  })
}

const readFreeAI = Effect.fnUntraced(
  function* (provider: Provider.Info | undefined, auth: Auth.Interface) {
    const { id, base } = FreeModeGateways.info("freeai")
    const item = providerWithEffectiveModel(provider, id)
    if (!item) return []
    const configured = item.options.baseURL
    if (configured !== undefined && (typeof configured !== "string" || configured.replace(/\/+$/, "") !== base))
      return []
    if (item.options.fetch !== undefined) return []
    const stored = yield* auth.get(item.id)
    const token =
      typeof item.options.apiKey === "string"
        ? item.options.apiKey
        : (item.key ?? (stored?.type === "api" ? stored.key : undefined))
    const key = token?.trim()
    if (!key) return []
    const route = yield* Effect.promise(() => FreeModeGateways.verify("freeai", fetch, key))
    return route ? [{ provider: "freeai", route, item, key } satisfies GatewayEntry] : []
  },
  Effect.catchTag("AuthError", () =>
    Effect.logWarning("Could not read FreeAI credentials for Free Mode; no FreeAI routes available.").pipe(
      Effect.as([]),
    ),
  ),
)

function readKilo(provider: Provider.Info | undefined) {
  return Effect.gen(function* () {
    const item = providerWithEffectiveModel(provider, FreeModeGateways.info("kilo").id)
    if (!item) return []
    const route = yield* Effect.promise(() => FreeModeGateways.verify("kilo", fetch))
    return route ? [{ provider: "kilo", route, item } satisfies GatewayEntry] : []
  })
}

function modelName(entry: Entry) {
  if (entry.provider === "opencode") return entry.route.name
  return entry.provider === "openrouter" ? names[entry.route.id] : FreeModeGateways.info(entry.provider).label
}

function providerName(entry: Entry) {
  if (entry.provider === "opencode") return "OpenCode Zen"
  return entry.provider === "openrouter" ? "OpenRouter" : FreeModeGateways.info(entry.provider).name
}

function normalized(entry: Entry, baseURL: string): Provider.Model {
  const route = entry.route
  const textOnly = { text: true, audio: false, image: false, video: false, pdf: false }
  return {
    id: ModelV2.ID.make(route.id),
    providerID: entry.item.id,
    name: modelName(entry),
    api: { id: route.id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: textOnly,
      output: textOnly,
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: route.context, output: Math.min(route.output, 32000) },
    status: "active",
    headers: {},
    options: {},
    release_date: "",
    variants: {},
  }
}

const readOpenRouter = Effect.fnUntraced(function* (item: Provider.Info | undefined, auth: Auth.Interface) {
  const account = yield* openRouterAccount(item, auth)
  if (!account || !(yield* Effect.promise(() => FreeMode.verifyAccount(account.key, account.policy)))) return []
  const routes = yield* Effect.promise(source)
  return routes
    .filter((route) => providerWithEffectiveModel(account.item, route.id))
    .map((route): OpenRouterEntry => ({ ...account, provider: "openrouter", route }))
})

const rankCatalog = Effect.fn("FreeModeRuntime.rankCatalog")(function* (pins: string[], refresh = false) {
  const directory = yield* InstanceState.directory
  const database = yield* Database.Service
  const providers = yield* Provider.use.list()
  const auth = yield* Auth.Service
  const now = Date.now()
  if (refresh) cached = undefined
  const groups = yield* Effect.all(
    [
      readOpenRouter(providers[openRouterID], auth),
      readFreeAI(providers[ProviderV2.ID.make("freeai")], auth),
      readKilo(providers[ProviderV2.ID.make("kilo")]),
      Effect.succeed(readOpenCodeZen(providers[ProviderV2.ID.make("opencode")])),
    ],
    { concurrency: "unbounded" },
  )
  const routes: Entry[] = [...groups[0], ...groups[1], ...groups[2], ...groups[3]]
  const cooldown = cooldowns.get(directory)
  const candidates = yield* Effect.forEach(routes, (entry) => {
    const id = FreeRoute.key(entry.provider, entry.route.id)
    return FreeModeHistory.read({
      db: database.db,
      directory,
      providerID: entry.item.id,
      modelID: entry.route.id,
      now,
    }).pipe(
      Effect.catch(() => Effect.succeed([])),
      Effect.map((observations) => ({
        id,
        entry,
        observations,
        cooldownUntil: cooldown?.get(id),
        pinned: FreeRoute.pinned(
          pins,
          entry.provider,
          entry.route.id,
          entry.provider === "opencode" ? entry.route.catalogFree : undefined,
        ),
      })),
    )
  })
  return FreeModeRanking.rank(candidates, now)
})

export const ranked = Effect.fn("FreeModeRuntime.ranked")(function* (pins: string[], refresh = false) {
  const candidates = yield* rankCatalog(pins, refresh)
  return candidates.map(({ route, stats }) => ({
    id: route.entry.route.id,
    providerID: route.entry.item.id,
    providerName: providerName(route.entry),
    name: modelName(route.entry),
    pinned: route.pinned,
    ready: (route.cooldownUntil ?? 0) <= Date.now(),
    stats,
  }))
})

export const select = Effect.fn("FreeModeRuntime.select")(function* (pins: string[], requested: Provider.Model) {
  const directory = yield* InstanceState.directory
  const options = yield* rankCatalog(pins)
  const requestedEntry = options.find(
    (option) => option.route.entry.provider === requested.providerID && option.route.entry.route.id === requested.id,
  )?.route.entry
  const preferred = FreeRoute.pinned(
    pins,
    requested.providerID,
    requested.id,
    requestedEntry?.provider === "opencode" ? requestedEntry.route.catalogFree : undefined,
  )
    ? FreeRoute.key(requested.providerID, requested.id)
    : undefined
  const chosen = options.find(
    (option) => (!preferred || option.route.id === preferred) && (option.route.cooldownUntil ?? 0) <= Date.now(),
  )
  if (!chosen) {
    // Every route is cooling down after a refusal. Say when the first one returns
    // instead of claiming no free model exists: the user can wait for that.
    const now = Date.now()
    const returns = options
      .map((option) => option.route.cooldownUntil ?? 0)
      .filter((until) => until > now)
      .sort((left, right) => left - right)[0]
    if (returns === undefined) return yield* Effect.fail(new FreeMode.NoRouteError())
    const minutes = Math.max(1, Math.ceil((returns - now) / 60_000))
    return yield* Effect.fail(
      new FreeMode.NoRouteError(
        `Every free model is cooling down after a provider refusal. The first one returns in about ${minutes} minute${minutes === 1 ? "" : "s"}. No inference request sent.`,
      ),
    )
  }
  const { id, entry } = chosen.route
  const route = entry.route
  const baseURL =
    entry.provider === "openrouter"
      ? endpoint
      : entry.provider === "opencode"
        ? entry.baseURL
        : FreeModeGateways.info(entry.provider).base
  const model = normalized(entry, baseURL)
  const provider = yield* Provider.Service
  const config = yield* Config.Service
  const bridge = yield* EffectBridge.make()
  const guardedFetch: typeof fetch = Object.assign(
    async (...[url, init]: Parameters<typeof fetch>) => {
      const target = url instanceof Request ? url.url : url.toString()
      if (target !== `${baseURL}/chat/completions` || init?.method !== "POST" || typeof init.body !== "string")
        throw new FreeMode.NoRouteError()
      const signal = init.signal ?? undefined
      const payload: unknown = JSON.parse(init.body)
      const checkLocalPolicy = async () => {
        // Re-read after the remote check: a config reload can veto a route
        // that the client selected before preparing this request.
        const providers = await bridge.promise(provider.list(), { signal })
        const currentProvider = providerWithEffectiveModel(providers[entry.item.id], route.id)
        const current = currentProvider?.models[route.id]
        if (!current || (cooldowns.get(directory)?.get(id) ?? 0) > Date.now()) throw new FreeMode.NoRouteError()
        if (
          entry.provider === "opencode" &&
          ((currentProvider.options.baseURL !== undefined &&
            (typeof currentProvider.options.baseURL !== "string" ||
              currentProvider.options.baseURL.replace(/\/+$/, "") !== zenBaseURL)) ||
            typeof currentProvider.options.fetch !== "function" ||
            current.catalogFree !== true ||
            !OpenCodeZen.zeroCost(current.cost) ||
            current.api.url.replace(/\/+$/, "") !== zenBaseURL ||
            current.api.npm !== "@ai-sdk/openai-compatible" ||
            current.status !== "active" ||
            current.limit.context < model.limit.context ||
            current.limit.output < model.limit.output ||
            !current.capabilities.toolcall ||
            !current.capabilities.input.text ||
            !current.capabilities.output.text)
        )
          throw new FreeMode.NoRouteError()
        return currentProvider
      }
      let response: Response
      if (entry.provider === "opencode") {
        const currentProvider = await checkLocalPolicy()
        const headers = new Headers()
        const requestHeaders = new Headers(init.headers)
        for (const name of [
          "content-type",
          "x-opencode-project",
          "x-opencode-session",
          "x-opencode-request",
          "x-opencode-client",
          "user-agent",
        ]) {
          const value = requestHeaders.get(name)
          if (value) headers.set(name, value)
        }
        response = await (currentProvider.options.fetch as typeof fetch)(target, {
          method: "POST",
          redirect: "error",
          body: JSON.stringify(FreeMode.checkedBody(payload, route.id)),
          signal,
          headers,
        })
      } else {
        const body = await (async () => {
          if (entry.provider === "openrouter") {
            const currentCatalog = (await source()).find((candidate) => candidate.id === entry.route.id)
            if (!currentCatalog || !(await FreeMode.verifyAccount(entry.key, entry.policy, fetch, signal)))
              throw new FreeMode.NoRouteError()
            // OpenRouter's filter is not atomic; validate the authenticated singleton before POST.
            const live = await FreeMode.verifyEndpoint(currentCatalog, fetch, entry.key, signal)
            if (!live || live.context < model.limit.context || live.output < model.limit.output)
              throw new FreeMode.NoRouteError()
            await checkLocalPolicy()
            return FreeMode.safeBody(payload, live)
          }
          const live = await FreeModeGateways.verify(entry.provider, fetch, entry.key, signal)
          if (!live || live.context < model.limit.context || live.output < model.limit.output)
            throw new FreeMode.NoRouteError()
          const deny =
            entry.provider === "kilo" &&
            (await bridge.promise(config.get(), { signal })).free_mode?.kilo_data_collection === "deny"
          await checkLocalPolicy()
          return FreeModeGateways.safeBody(payload, live, deny)
        })()
        response = await fetch(target, {
          method: "POST",
          redirect: "error",
          body,
          signal,
          // Do not carry SDK/plugin/user overrides across the verified boundary.
          headers: {
            "Content-Type": "application/json",
            ...(entry.key ? { Authorization: `Bearer ${entry.key}` } : {}),
          },
        })
      }
      if (response.status === 429 || response.status >= 500) {
        const now = Date.now()
        // The refusal body says whether this recovers in seconds or only when a daily
        // quota resets. Read a bounded copy; the response itself is handed back intact.
        const body = response.status === 429 || response.status >= 500 ? await FreeModeCooldown.readBody(response) : ""
        const wait = FreeModeCooldown.forResponse({
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          body,
          now,
        })
        const prior = cooldowns.get(directory) ?? new Map<string, number>()
        prior.set(id, now + wait)
        cooldowns.set(directory, prior)
      }
      return response
    },
    // Bun includes preconnect in the fetch type. Do not expose a network path outside the guard.
    { preconnect() {} },
  )
  const sdk = yield* Effect.promise(() => import("@ai-sdk/openai-compatible"))
  const language = sdk
    .createOpenAICompatible({
      name: entry.provider,
      baseURL,
      apiKey: entry.provider === "opencode" ? "public" : (entry.key ?? "anonymous"),
      fetch: guardedFetch,
    })
    .languageModel(route.id)
  return { model, language, provider: { ...entry.item, options: {} } }
})

export * as FreeModeRuntime from "./free-mode-runtime"
