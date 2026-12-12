import { describe, expect, test } from "bun:test"
import { FREEAI_BASE_URL, FREEAI_ENV, FREEAI_MODEL_ID, FREEAI_PROVIDER_ID, providerInfo } from "../../src/provider/freeai"

describe("FreeAI provider", () => {
  test("registers the static free coding route with exact API metadata", () => {
    const info = providerInfo()
    expect(String(info.id)).toBe(FREEAI_PROVIDER_ID)
    expect(info.name).toBe("FreeAI")
    expect(info.env).toEqual([FREEAI_ENV])
    expect(Object.keys(info.models)).toEqual([FREEAI_MODEL_ID])
    const model = info.models[FREEAI_MODEL_ID]
    expect(model.name).toBe("Free")
    expect(String(model.id)).toBe("auto/coding")
    expect(model.api).toEqual({ id: "auto/coding", url: FREEAI_BASE_URL, npm: "@ai-sdk/openai-compatible" })
    expect(model.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
    expect(model.capabilities.toolcall).toBe(false)
    expect(model.capabilities.input.text).toBe(true)
  })
})
