import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"

import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery, WorkspaceRoutingQueryFields } from "../middleware/workspace-routing"
import { described } from "./metadata"
import { ProviderV2 } from "@opencode-ai/core/provider"

const root = "/provider"

const ProviderAuthErrorName = Schema.Union([
  Schema.Literal("BadRequest"),
  Schema.Literal("ProviderAuthOauthMissing"),
  Schema.Literal("ProviderAuthOauthCodeMissing"),
  Schema.Literal("ProviderAuthOauthCallbackFailed"),
  Schema.Literal("ProviderAuthValidationFailed"),
])
export class ProviderAuthApiError extends Schema.ErrorClass<ProviderAuthApiError>("ProviderAuthError")(
  {
    name: ProviderAuthErrorName,
    data: Schema.Struct({
      providerID: Schema.optional(ProviderV2.ID),
      field: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
      kind: Schema.optional(Schema.String),
    }),
  },
  { httpApiStatus: 400 },
) {}

export class FreeModeWriteError extends Schema.ErrorClass<FreeModeWriteError>("FreeModeWriteError")(
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export const ProviderProbeInput = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: Schema.String,
})
export const ProviderProbeResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "transient", "error"]),
  latencyMs: Schema.Number,
  skipped: Schema.optional(Schema.Literal(true)).annotate({
    description: "No inference request ran; not a provider health result",
  }),
})

const TTFT = Schema.Struct({ latest: Schema.Finite, median: Schema.Finite, samples: Schema.Finite })
const FreeModeStatus = Schema.Struct({
  enabled: Schema.Boolean,
  pins: Schema.optional(Schema.Array(Schema.String)),
  candidates: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      providerID: Schema.optional(Schema.String),
      providerName: Schema.optional(Schema.String),
      name: Schema.String,
      ready: Schema.Boolean,
      pinned: Schema.Boolean,
      ttft: Schema.optional(TTFT),
    }),
  ),
  automatic: Schema.optional(Schema.String),
  automaticProviderID: Schema.optional(Schema.String),
  kiloDataCollection: Schema.optional(Schema.Literal("deny")),
})
export const FreeModeInput = Schema.Struct({
  enabled: Schema.Boolean,
  pins: Schema.Array(Schema.String),
})
export const TTFTQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  providerID: ProviderV2.ID,
  modelID: Schema.String,
})

export const ProviderApi = HttpApi.make("provider")
  .add(
    HttpApiGroup.make("provider")
      .add(
        HttpApiEndpoint.get("list", root, {
          query: WorkspaceRoutingQuery,
          success: described(Provider.ListResult, "List of providers"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "provider.list",
            summary: "List providers",
            description: "Get a list of all available AI providers, including both available and connected ones.",
          }),
        ),
        HttpApiEndpoint.get("auth", `${root}/auth`, {
          query: WorkspaceRoutingQuery,
          success: described(ProviderAuth.Methods, "Provider auth methods"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "provider.auth",
            summary: "Get provider auth methods",
            description: "Retrieve available authentication methods for all AI providers.",
          }),
        ),
        HttpApiEndpoint.get("freeMode", `${root}/free-mode`, {
          query: WorkspaceRoutingQuery,
          success: FreeModeStatus,
        }).annotateMerge(OpenApi.annotations({ identifier: "provider.free_mode", summary: "Get Free Mode status" })),
        HttpApiEndpoint.put("setFreeMode", `${root}/free-mode`, {
          query: WorkspaceRoutingQuery,
          payload: FreeModeInput,
          success: FreeModeStatus,
          error: FreeModeWriteError,
        }).annotateMerge(OpenApi.annotations({ identifier: "provider.set_free_mode", summary: "Set Free Mode" })),
        HttpApiEndpoint.get("ttft", `${root}/ttft`, {
          query: TTFTQuery,
          success: Schema.NullOr(TTFT),
        }).annotateMerge(
          OpenApi.annotations({ identifier: "provider.ttft", summary: "Get recent local time to first token" }),
        ),
        HttpApiEndpoint.post("probe", `${root}/probe`, {
          query: WorkspaceRoutingQuery,
          payload: ProviderProbeInput,
          success: described(ProviderProbeResult, "Probe outcome"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "provider.probe",
            summary: "Probe a model",
            description:
              "Send one tiny request to a model and report whether it answered. Failures that are likely to pass on their own, such as rate limits and network errors, are reported as transient.",
          }),
        ),
        HttpApiEndpoint.post("authorize", `${root}/:providerID/oauth/authorize`, {
          params: { providerID: ProviderV2.ID },
          query: WorkspaceRoutingQuery,
          payload: ProviderAuth.AuthorizeInput,
          success: described(Schema.UndefinedOr(ProviderAuth.Authorization), "Authorization URL and method"),
          error: ProviderAuthApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "provider.oauth.authorize",
            summary: "Start OAuth authorization",
            description: "Start the OAuth authorization flow for a provider.",
          }),
        ),
        HttpApiEndpoint.post("callback", `${root}/:providerID/oauth/callback`, {
          params: { providerID: ProviderV2.ID },
          query: WorkspaceRoutingQuery,
          payload: ProviderAuth.CallbackInput,
          success: described(Schema.Boolean, "OAuth callback processed successfully"),
          error: ProviderAuthApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "provider.oauth.callback",
            summary: "Handle OAuth callback",
            description: "Handle the OAuth callback from a provider after user authorization.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "provider",
          description: "Experimental HttpApi provider routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "silvercode experimental HttpApi",
      version: "0.0.1",
      description: "Experimental HttpApi surface for selected instance routes.",
    }),
  )
