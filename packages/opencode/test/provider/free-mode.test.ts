import { expect, test } from "bun:test"
import { FreeMode } from "../../src/provider/free-mode"

const glm = {
  id: "z-ai/glm-5.3:free" as const,
  context_length: 1000000,
  top_provider: { max_completion_tokens: 12000 },
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  supported_parameters: ["tools"],
  pricing: { prompt: "0", completion: "0.0" },
}

test("admits only versioned curated coding routes with explicit zero pricing and tools", () => {
  expect(FreeMode.eligibility({ data: [glm] })).toEqual([{ id: glm.id, context: 1000000, output: 12000 }])
  for (const model of [
    { ...glm, id: "openrouter/free" },
    { ...glm, id: "z-ai/glm-5.3" }, // $0 alone doesn't mean it uses the free quota.
    { ...glm, id: "prime-intellect/intellect-4" },
    { ...glm, alias_target: { slug: "z-ai/glm-5.3" } },
    { ...glm, is_alias: true },
    { ...glm, id: "scaledown/toolcall:free" },
    { ...glm, id: "liquid/lfm-3-1.7b:free" },
    { ...glm, id: "meta-llama/llama-guard-3-8b:free" },
    { ...glm, id: "~z-ai/glm-latest:free" },
    { ...glm, pricing: { prompt: "0" } },
    { ...glm, pricing: { prompt: "0", completion: "-1" } },
    { ...glm, pricing: { ...glm.pricing, request: "0.001" } },
    { ...glm, pricing: { ...glm.pricing, request: null } },
    { ...glm, supported_parameters: [] },
  ])
    expect(FreeMode.eligibility({ data: [model] })).toEqual([])
  expect(FreeMode.eligibility({ data: [glm, glm] })).toEqual([])
  expect(
    FreeMode.eligibility({ data: [{ ...glm, id: "prime-intellect/intellect-4:free" }, glm] }).map((item) => item.id),
  ).toEqual([glm.id, "prime-intellect/intellect-4:free"])
})

test("locks the actual wire body and rejects altered or separately billed routes", () => {
  const route = FreeMode.eligibility({ data: [glm] })[0]!
  const body = { model: route.id, messages: [{ role: "user", content: "test" }], stream: true }
  expect(JSON.parse(FreeMode.safeBody({ ...body, provider: { max_price: { prompt: 100 } } }, route))).toEqual({
    ...body,
    provider: {
      allow_fallbacks: false,
      require_parameters: true,
      only: ["decart/fp4"],
      max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
    },
  })
  for (const request of [
    { ...body, model: "z-ai/glm-5.3" },
    { ...body, models: ["z-ai/glm-5.3"] },
    // Even a free array would bypass the application's route-specific checks.
    { ...body, models: ["recursive/flint-v1.1:free"] },
    { ...body, plugins: [{ id: "web" }] },
    { ...body, service_tier: "priority" },
    { ...body, tools: [{ type: "web_search" }] },
    {
      ...body,
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/image" } }] }],
    },
  ])
    expect(() => FreeMode.safeBody(request, route)).toThrow(FreeMode.NoRouteError)
})

test("requires one unambiguous endpoint and uses the smaller catalog and endpoint limits", () => {
  const route = FreeMode.eligibility({ data: [glm] })[0]!
  const endpoint = {
    model_id: route.id,
    tag: "decart/fp4",
    status: 0,
    service_tier: null,
    context_length: 64000,
    max_completion_tokens: 4096,
    pricing: glm.pricing,
    supported_parameters: ["tools"],
    supports_tool_choice: { auto: true },
  }
  const details = (...endpoints: unknown[]) => ({ data: { id: route.id, endpoints } })
  expect(FreeMode.matchEndpoint(route, details(endpoint))).toEqual({ id: route.id, context: 64000, output: 4096 })
  expect(
    FreeMode.matchEndpoint(route, details({ ...endpoint, context_length: 1048576, max_completion_tokens: 25000 })),
  ).toEqual(route)
  expect(FreeMode.matchEndpoint(route, details(endpoint, { ...endpoint, tag: "decart/fp8" }))).toBeDefined()
  for (const invalid of [
    [endpoint, endpoint],
    [endpoint, { ...endpoint, tag: "decart/fp4/us" }],
    [endpoint, { ...endpoint, tag: "Decart/fp4/eu" }],
    [endpoint, { ...endpoint, tag: undefined }],
    [{ ...endpoint, context_length: 8000, max_completion_tokens: 2000 }],
    [{ ...endpoint, context_length: 63999 }],
    [{ ...endpoint, max_completion_tokens: 4095 }],
    [{ ...endpoint, context_length: null }],
    [{ ...endpoint, max_completion_tokens: "4096" }],
    [{ ...endpoint, pricing: { ...glm.pricing, request: "0.01" } }],
    [{ ...endpoint, tag: "paid-provider" }],
    [{ ...endpoint, service_tier: "priority" }],
    [{ ...endpoint, status: -5 }],
    [{ ...endpoint, supports_tool_choice: { auto: false } }],
  ])
    expect(FreeMode.matchEndpoint(route, details(...invalid))).toBeUndefined()
})

test("validates separate inference and policy keys against the same workspace and refuses unknown side routes", async () => {
  const workspace = "00000000-1234-1234-1234-000000000000"
  const hits: string[] = []
  let byok: { disabled: boolean }[] = []
  let malformedSecondPage: "duplicate" | "count" | undefined
  let shadow: unknown = []
  let deployments: unknown = []
  let privateStatus = 200
  let shadowStatus = 200
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    hits.push(url.pathname)
    expect(init?.redirect).toBe("error")
    if (url.pathname === "/api/v1/key") {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer inference")
      return Response.json({ data: { workspace_id: workspace, is_management_key: false, is_provisioning_key: false } })
    }
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer policy")
    if (url.pathname === "/api/v1/private-endpoints")
      return Response.json({ data: deployments }, { status: privateStatus })
    expect(url.searchParams.get("workspace_id")).toBe(workspace)
    if (url.pathname === "/api/v1/byok") {
      const offset = Number(url.searchParams.get("offset"))
      const limit = Number(url.searchParams.get("limit"))
      return Response.json({
        total_count: byok.length + Number(offset > 0 && malformedSecondPage === "count"),
        data: byok.slice(offset, offset + limit).map((item, index) => ({
          id: String(offset > 0 && malformedSecondPage === "duplicate" ? index : offset + index),
          ...item,
        })),
      })
    }
    return Response.json({ data: shadow }, { status: shadowStatus })
  }) as typeof fetch
  expect(await FreeMode.verifyAccount("inference", undefined, fetcher)).toBe(false)
  expect(await FreeMode.verifyAccount("inference", "inference", fetcher)).toBe(false)
  expect(hits).toEqual([])
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(true)
  expect(hits.sort()).toEqual([
    "/api/v1/byok",
    "/api/v1/key",
    "/api/v1/private-endpoints",
    "/api/v1/routing/shadow-rules",
  ])
  byok = Array.from({ length: 101 }, () => ({ disabled: true }))
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(true)
  malformedSecondPage = "count"
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  malformedSecondPage = "duplicate"
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  malformedSecondPage = undefined
  byok[100] = { disabled: false }
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  byok = Array.from({ length: 501 }, () => ({ disabled: true }))
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  byok = [{ disabled: false }]
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  byok = [{ disabled: true }]
  shadow = [{ enabled: true }]
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  shadow = []
  shadowStatus = 403
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  shadowStatus = 200
  deployments = [{ status: "active" }]
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
  deployments = []
  privateStatus = 403
  expect(await FreeMode.verifyAccount("inference", "policy", fetcher)).toBe(false)
})
