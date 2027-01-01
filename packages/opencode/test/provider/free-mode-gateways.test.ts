import { expect, test } from "bun:test"
import { FreeModeGateways } from "../../src/provider/free-mode-gateways"
import { FreeRoute } from "@opencode-ai/core/provider/free-route"

const freeAI = { id: FreeRoute.freeAICoding, context_length: 128000, free: true }
const kilo = {
  id: FreeRoute.kiloAutoFree,
  context_length: 256000,
  pricing: { prompt: "0", completion: "0", web_search: "0" },
  supported_parameters: ["tools"],
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  top_provider: { max_completion_tokens: 32768 },
}

test("requires exact API-labeled routes, explicit zeros and suitable coding limits", () => {
  expect(FreeModeGateways.match("freeai", { data: [freeAI] })?.output).toBe(4096)
  expect(FreeModeGateways.match("kilo", { data: [kilo] })?.context).toBe(256000)
  for (const model of [
    { ...freeAI, id: "auto/chat:free" },
    { ...freeAI, free: false },
    { ...freeAI, free: undefined },
    { ...freeAI, context_length: 8192 },
    { ...freeAI, tool_call: false },
  ])
    expect(FreeModeGateways.match("freeai", { data: [model] })).toBeUndefined()
  for (const model of [
    { ...kilo, id: "kilo-auto/efficient" },
    { ...kilo, pricing: { ...kilo.pricing, web_search: "1" } },
    { ...kilo, pricing: { prompt: "0" } },
    { ...kilo, supported_parameters: [] },
    { ...kilo, top_provider: { max_completion_tokens: 2048 } },
  ])
    expect(FreeModeGateways.match("kilo", { data: [model] })).toBeUndefined()
  expect(FreeModeGateways.match("kilo", { data: [kilo, kilo] })).toBeUndefined()
  expect(FreeRoute.supportsPin("opencode", "big-pickle", true)).toBe(true)
  expect(FreeRoute.supportsPin("opencode", "gpt-5.5-pro", false)).toBe(false)
  expect(FreeRoute.supportsPin("opencode", "big-pickle")).toBe(false)
  expect(FreeRoute.pinned(["opencode:big-pickle"], "opencode", "big-pickle", true)).toBe(true)
  expect(FreeRoute.pinned(["opencode:gpt-5.5-pro"], "opencode", "gpt-5.5-pro", false)).toBe(false)
})

test("routes with only the expected credential, locked targets, and no custom fallbacks", async () => {
  const requests: Request[] = []
  const fetcher = Object.assign(
    async (...[input, init]: Parameters<typeof fetch>) => {
      const request = new Request(input, init)
      requests.push(request)
      return Response.json({ data: request.url.startsWith("https://www.freeai.com/") ? [freeAI] : [kilo] })
    },
    { preconnect() {} },
  )
  expect(await FreeModeGateways.verify("freeai", fetcher)).toBeUndefined()
  expect(await FreeModeGateways.verify("kilo", fetcher, "not-anonymous")).toBeUndefined()
  expect(requests).toHaveLength(0)
  const a = await FreeModeGateways.verify("freeai", fetcher, "test-free-token")
  const b = await FreeModeGateways.verify("kilo", fetcher)
  expect(requests.map((r) => [r.url, r.redirect, r.headers.get("Authorization")])).toEqual([
    ["https://www.freeai.com/api/v1/models", "error", "Bearer test-free-token"],
    ["https://ai-gateway.kilo.ai/api/v1/models", "error", null],
  ])
  if (!a || !b) throw new Error("Test fixture routes were not verified")
  const messages = [{ role: "user", content: "fixture" }]
  expect(JSON.parse(FreeModeGateways.safeBody({ model: a.id, messages, provider: { order: ["paid"] } }, a))).toEqual({
    model: a.id,
    messages,
  })
  const kiloBody = { model: b.id, messages, provider: { data_collection: "allow", order: ["paid"] } }
  expect(JSON.parse(FreeModeGateways.safeBody(kiloBody, b))).toEqual({ model: b.id, messages })
  expect(JSON.parse(FreeModeGateways.safeBody(kiloBody, b, true))).toEqual({
    model: b.id,
    messages,
    provider: { data_collection: "deny" },
  })
  expect(JSON.parse(FreeModeGateways.safeBody({ model: a.id, messages }, a, true))).toEqual({ model: a.id, messages })
  expect(() => FreeModeGateways.safeBody({ model: b.id, messages, models: ["paid"] }, b)).toThrow()
  expect(() => FreeModeGateways.safeBody({ model: "kilo-auto/efficient", messages }, b)).toThrow()
  expect(FreeRoute.pinned(["other:kilo-auto/free"], "kilo", b.id)).toBe(false)
  expect(FreeRoute.pinned(["z-ai/glm-5.3:free"], "openrouter", "z-ai/glm-5.3:free")).toBe(true)
})
