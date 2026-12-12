/** FreeAI exposes an OpenAI-compatible Chat Completions API. Its auto route
 * is supplied as a static model because the service has no required discovery
 * endpoint; authentication is a bearer API token from FreeAI Settings. */
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { Info, Model } from "./provider"

export const FREEAI_PROVIDER_ID = "freeai"
export const FREEAI_BASE_URL = "https://www.freeai.com/api/v1"
export const FREEAI_ENV = "FREEAI_API_KEY"
export const FREEAI_MODEL_ID = "auto/coding"

export function providerInfo(): Info {
  const modelID = FREEAI_MODEL_ID
  const model: Model = {
    id: ModelV2.ID.make(modelID),
    providerID: ProviderV2.ID.make(FREEAI_PROVIDER_ID),
    name: "Free",
    family: "",
    api: { id: modelID, url: FREEAI_BASE_URL, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128_000, output: 16_384 },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  }
  return {
    id: ProviderV2.ID.make(FREEAI_PROVIDER_ID),
    name: "FreeAI",
    source: "custom",
    env: [FREEAI_ENV],
    options: {},
    models: { [modelID]: model },
  }
}
