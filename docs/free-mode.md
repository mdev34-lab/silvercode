# Free Mode and local TTFT

Free Mode is off by default and applies to the project directory. Manual mode keeps the normal choice of model, favorites, and variants. In Free Mode, the picker names the automatic choice in the header and lists only the other eligible routes below it. The header is part of the available set, not an extra route chosen outside it. Opening an alternative shows its details without changing the active model. A pinned eligible route keeps priority across providers. If an explicitly selected pin cannot run, the request stops instead of silently replacing it. The app still recognizes saved OpenRouter pins written by older versions.

## Free badge and route eligibility

The manual picker shows `Free` when the provider catalog identifies an entry as free, including beside an existing health indicator. The badge describes the catalog offer, not an account-level promise or an invitation to route automatically. An automatic route also needs a provider-specific check for an exact model, a supported free billing path, text and function tools, and sufficient context and output limits. A live vendor catalog cannot bring back a model that is absent from Silvercode's effective provider list or blocked by its model allow/block lists. The app does not send test prompts to qualify a route.

| Provider | Automatic route and checks |
| --- | --- |
| FreeAI | `auto/coding:free` only. Requires a FreeAI token, the official origin, and `free: true` in the current catalog for that exact route. FreeAI documents a free token, disallows calls to nonfree routes and pays for any backup itself. Silvercode does not choose a backup or forward custom provider settings. |
| Kilo Gateway | `kilo-auto/free` only, through the official anonymous gateway. The exact model must report zero prices and supported text and tools. Silvercode sends no Kilo key, organization, or BYOK settings. By default it uses Kilo's ordinary free routing policy, which can send prompts to upstreams that retain or use them. The picker shows a notice when Kilo is the automatic choice. You can opt in to Kilo's `data_collection: "deny"` policy below. |
| OpenRouter | Only reviewed `:free` variants with an authenticated, zero-price endpoint and account checks described below. |
| OpenCode Zen | Catalog-free entries can show `Free`. Zen describes these offers as temporary and restricts access to OpenCode. Silvercode does not automatically send to Zen in Free Mode. |
| Pollinations | The picker can show `Free` from the catalog, but the badge alone does not prove that a request on the configured account cannot debit its balance. Free Mode does not route there. |

Sources: [FreeAI documentation](https://www.freeai.com/docs), [FreeAI errors](https://www.freeai.com/docs/errors), [Kilo authentication](https://kilo.ai/docs/gateway/authentication), [Kilo models and providers](https://kilo.ai/docs/gateway/models-and-providers), [Kilo API request format](https://kilo.ai/docs/gateway/api-reference), [Zen terms](https://opencode.ai/docs/zen/), and [Pollinations model catalog](https://github.com/pollinations/pollinations/blob/main/gen.pollinations.ai/src/docs/models.md).

### Opt in to Kilo's collection restriction

In `opencode.json` or `opencode.jsonc`, set:

```json
{
  "free_mode": {
    "kilo_data_collection": "deny"
  }
}
```

This asks Kilo to refuse upstreams that require data collection. If the restriction leaves no route, Silvercode does not retry without it. It is not a guarantee that no service retains data. The setting applies only to Kilo requests sent by Free Mode and does not change manual routing or other providers.

## Dispatch boundaries

Each inference attempt sends one exact model to that provider's verified host. Before the POST, Silvercode checks current route metadata again. Requests reject redirects, media, server tools, plugins, and unknown options. Silvercode does not retry through a paid route; a later attempt may choose another independently verified free route, subject to pin and cooldown policy. FreeAI and Kilo select upstreams within their documented free offers, which is different from Silvercode choosing a fallback. Provider policy and metadata can change between the check and request; these are not atomic transactions.

OpenRouter also needs a reviewed public endpoint tag, explicit zero prices, text, automatic function tool choice, at least 64,000 context tokens and 4,096 completion tokens. Its requests set all supported price ceilings to zero, disallow provider fallbacks, and restrict selection to the reviewed endpoint tag. OpenRouter matches tags by prefix, so Silvercode verifies immediately before inference that the tag matches exactly one reviewed endpoint using the inference credential. The advertised context and output limits cannot exceed the previously verified model/endpoint limits or Silvercode's own cap. Public catalog results can be cached for 30 seconds; authenticated route and account checks happen again at dispatch.

An OpenRouter inference key must identify a workspace. An independently configured `OPENROUTER_FREE_MODE_POLICY_KEY` must be able to verify that workspace has no active BYOK credentials or shadow rules and the organization has no private endpoints. Use a read-only scoped key where available and do not use it as the inference key. A missing policy key, an incomplete BYOK list (up to five documented pages, 500 configurations), or any error, including a 403 on the Enterprise beta shadow-rules endpoint, makes OpenRouter unavailable, not the other providers. These reads do not prove that account settings stayed unchanged between checks. Silvercode does not create keys or change account settings.

OpenRouter sources: [free variants](https://openrouter.ai/docs/guides/routing/model-variants/free), [provider pricing and routing](https://openrouter.ai/docs/guides/routing/provider-selection), [BYOK](https://openrouter.ai/docs/guides/overview/auth/byok), [workspace BYOK check](https://openrouter.ai/docs/api/api-reference/byok/list-byok-provider-credentials), [shadow rules](https://openrouter.ai/docs/api/api-reference/shadow-routing/list-shadow-rules), [private endpoints](https://openrouter.ai/docs/api/api-reference/private-endpoints/list-private-endpoints).

Free Mode refuses activation while a manual request is active in any Silvercode process using the same local state directory, resolved project path, and process namespace. A request holds a filesystem lease from admission through the end of its stream or cancellation. A paused process retains its lease; abandoned leases are removed only when the owning process is confirmed gone on that host. The v2 runner, inference probes, and standalone agent generation do not dispatch in Free Mode. Skipped probes do not change manual-model health or count as provider failures. V1 chat, titles, summaries, and compaction use the guarded stream. This does not cover older Silvercode versions, another state directory, project path aliases, shared disks across hosts or PID namespaces, shell commands, or third-party plugins. An inference request already sent before cancellation cannot be unsent.

## Coding suitability

The reviewed OpenRouter list is intentionally small: [GLM 5.3](https://openrouter.ai/z-ai/glm-5.3:free), [INTELLECT-4](https://www.primeintellect.ai/blog/intellect-4), and [Flint 1.1](https://huggingface.co/RecursiveSI/flint-v1.1). Their publishers give evidence of software-engineering and agentic tool work. Publisher results are not a head-to-head comparison and do not determine the order once there is enough local evidence. Flint is a coding-specific MoE with 39.8B total and roughly 2.5B active parameters, so its place comes from documented coding and tool use, not from size alone. Popularity, a `:free` suffix, or a `tools` flag by itself will not admit a model. Nemotron 3 Ultra remains outside this first quality shortlist; the exclusion is not a claim about current endpoint readiness.

## What changes the automatic choice

The server reads completed assistant turns already stored in the project database, grouped by actual provider and model. It compares recent successful requests, timeouts and errors first, then explicit frustration directed at a previous assistant response, structured review rework, and finally median TTFT and output tokens per second. The window is the latest 60 records per route from the last 14 days. Each comparison requires at least five observations on both sides. For rates, confidence intervals must separate before they change the order. Unknown outcomes, unrelated account errors, and canceled turns are not failures. Retries that succeed are not distinguishable from first-attempt successes in this history. Observed 429 and 5xx responses cause a short in-process cooldown. A 429 does not distinguish account quota from endpoint capacity. Free Mode does not read or promise remaining quota. Missing or inconclusive data leaves the stable order unchanged rather than inventing a quality score.

TTFT is measured locally from stream attempt start to the first nonempty generated text, reasoning or tool-argument delta. The details view reports the latest, median and sample count. It does not create new requests to measure a route. Historical data stored under a model alias is not presented when its original wire model cannot be confirmed.

Frustration detection uses local English and Brazilian Portuguese phrase lists. It ignores quoted text, Markdown block quotes, code, slash commands, and non-user text. A match can count against a route only if it is directed at the prior completed assistant turn in the same session, within 30 minutes. A match is a weak routing hint, not an assessment of the user. No detector results, message text, or derived counts are sent to a telemetry service.
