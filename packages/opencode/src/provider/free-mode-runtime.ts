import { Effect } from "effect"
import { FreeModePreference } from "@opencode-ai/core/session/free-mode-preference"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Database } from "@opencode-ai/core/database/database"
import { Auth } from "@/auth"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "./provider"
import { FreeMode } from "./free-mode"
import { FreeModeHistory } from "./free-mode-history"
import { FreeModeRanking } from "./free-mode-ranking"

const providerID = ProviderV2.ID.openrouter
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

const officialAccount = Effect.gen(function* () {
  const provider = yield* Provider.Service
  const auth = yield* Auth.Service
  const item = (yield* provider.list())[providerID]
  if (!item) return
  const base = item.options.baseURL
  if ((base !== undefined && base !== endpoint) || item.options.fetch !== undefined) return
  const stored = yield* auth.get(providerID)
  const key =
    typeof item.options.apiKey === "string"
      ? item.options.apiKey
      : (item.key ?? (stored?.type === "api" ? stored.key : undefined))
  if (!key || !key.trim()) return
  const policy = process.env.OPENROUTER_FREE_MODE_POLICY_KEY?.trim()
  if (!policy) return
  return { item, key: key.trim(), policy }
}).pipe(
  // A failed credential read must not be treated as permission to fall back to a configured key.
  Effect.catchTag("AuthError", () =>
    Effect.logWarning("Could not read OpenRouter credentials for Free Mode; no routes available.").pipe(
      Effect.as(undefined),
    ),
  ),
)

export function displayName(route: FreeMode.Route) {
  return names[route.id]
}

function normalized(route: FreeMode.Route): Provider.Model {
  const textOnly = { text: true, audio: false, image: false, video: false, pdf: false }
  return {
    id: ModelV2.ID.make(route.id),
    providerID,
    name: names[route.id],
    api: { id: route.id, url: endpoint, npm: "@ai-sdk/openai-compatible" },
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

export const ranked = Effect.fn("FreeModeRuntime.ranked")(function* (pins: string[], refresh = false) {
  const account = yield* officialAccount
  if (!account || !(yield* Effect.promise(() => FreeMode.verifyAccount(account.key, account.policy)))) return []
  return yield* rankCatalog(pins, refresh)
})

const rankCatalog = Effect.fn("FreeModeRuntime.rankCatalog")(function* (pins: string[], refresh = false) {
  const directory = yield* InstanceState.directory
  const database = yield* Database.Service
  const now = Date.now()
  if (refresh) cached = undefined
  const routes = yield* Effect.promise(source)
  const cooldown = cooldowns.get(directory)
  const candidates = yield* Effect.forEach(routes, (route) =>
    FreeModeHistory.read({
      db: database.db,
      directory,
      providerID,
      modelID: route.id,
      now,
    }).pipe(
      Effect.catch(() => Effect.succeed([])),
      Effect.map((observations) => ({
        id: route.id,
        route,
        observations,
        cooldownUntil: cooldown?.get(route.id),
        pinned: pins.includes(route.id),
      })),
    ),
  )
  return FreeModeRanking.rank(candidates, now)
})

export const select = Effect.fn("FreeModeRuntime.select")(function* (pins: string[], requested: Provider.Model) {
  const account = yield* officialAccount
  if (!account) return yield* Effect.fail(new FreeMode.NoRouteError())
  const directory = yield* InstanceState.directory
  const options = yield* rankCatalog(pins)
  const preferred = requested.providerID === providerID && pins.includes(requested.id) ? requested.id : undefined
  const chosen = options.find(
    (option) => (!preferred || option.route.id === preferred) && (option.route.cooldownUntil ?? 0) <= Date.now(),
  )
  if (!chosen) return yield* Effect.fail(new FreeMode.NoRouteError())
  const route = chosen.route.route
  const model = normalized(route)
  const guardedFetch: typeof fetch = Object.assign(
    async (...[url, init]: Parameters<typeof fetch>) => {
      const target = url instanceof Request ? url.url : url.toString()
      if (target !== FreeMode.completionURL() || init?.method !== "POST" || typeof init.body !== "string")
        throw new FreeMode.NoRouteError()
      const currentCatalog = (await source()).find((candidate) => candidate.id === route.id)
      if (!currentCatalog) throw new FreeMode.NoRouteError()
      const signal = init.signal ?? undefined
      if (!(await FreeMode.verifyAccount(account.key, account.policy, fetch, signal))) throw new FreeMode.NoRouteError()
      // `only` is not an atomic endpoint pin. Check the authenticated live
      // list, not just our cached public catalog, immediately before dispatch.
      const live = await FreeMode.verifyEndpoint(currentCatalog, fetch, account.key, signal)
      if (
        !live ||
        live.context < model.limit.context ||
        live.output < model.limit.output ||
        (cooldowns.get(directory)?.get(route.id) ?? 0) > Date.now()
      )
        throw new FreeMode.NoRouteError()
      const body = FreeMode.safeBody(JSON.parse(init.body), live)
      // Rebuild headers rather than trusting an optional paid-route/auth override
      // from provider configuration, plugin hooks or SDK middleware.
      const response = await fetch(target, {
        method: "POST",
        redirect: "error",
        body,
        signal: init.signal,
        headers: { Authorization: `Bearer ${account.key}`, "Content-Type": "application/json" },
      })
      if (response.status === 429 || response.status >= 500) {
        const prior = cooldowns.get(directory) ?? new Map<string, number>()
        const seconds = Number(response.headers.get("retry-after"))
        prior.set(
          route.id,
          Date.now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(300, seconds) * 1000 : 15_000),
        )
        cooldowns.set(directory, prior)
      }
      return response
    },
    // Bun includes preconnect in the fetch type. Do not expose a network path outside the guard.
    { preconnect() {} },
  )
  const sdk = yield* Effect.promise(() => import("@ai-sdk/openai-compatible"))
  const language = sdk
    .createOpenAICompatible({ name: providerID, baseURL: endpoint, apiKey: account.key, fetch: guardedFetch })
    .languageModel(route.id)
  return { model, language, provider: { ...account.item, options: {} } }
})

export * as FreeModeRuntime from "./free-mode-runtime"
