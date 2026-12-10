import { Effect, Schema, SchemaGetter } from "effect"
import { Route } from "../route/client"
import { Auth } from "../route/auth"
import { Endpoint } from "../route/endpoint"
import { Framing } from "../route/framing"
import { Protocol } from "../route/protocol"
import { Media } from "@opencode-ai/schema/media"
import { isContextOverflow } from "../provider-error"
import {
  LLMEvent,
  Usage,
  type FinishReason,
  type JsonSchema,
  type LLMRequest,
  type MediaPart,
  type ProviderMetadata,
  type ReasoningPart,
  type ToolCallPart,
  type ToolContent,
  type ToolDefinition,
  type ToolResultPart,
} from "../schema"
import { JsonObject, optionalArray, optionalNull, ProviderShared } from "./shared"
import { Lifecycle } from "./utils/lifecycle"
import { ToolSchemaProjection } from "./utils/tool-schema"
import { ToolStream } from "./utils/tool-stream"

// Kept distinct from `gemini` on purpose: this is a different interaction
// grammar (typed input steps) and a different endpoint, but it validates media
// against the same shared adapter so capability and lowering cannot diverge.
const ADAPTER = "google-interactions"
const media = Media.forProtocol(ADAPTER)!
export const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
export const PATH = "/interactions"

// =============================================================================
// Request Body Schema
// =============================================================================
// Content blocks are either text or a typed media block. The media block is
// data-only: Google accepts inline base64 for audio and video of the documented
// formats, so the body never carries a file reference the provider must fetch.
const TextPartSchema = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const MediaPartSchema = Schema.Struct({
  type: Schema.Literals(["audio", "video"]),
  data: Schema.String,
  mime_type: Schema.String,
})
const Content = Schema.Union([TextPartSchema, MediaPartSchema])
type Content = Schema.Schema.Type<typeof Content>

const FunctionTool = Schema.Struct({
  type: Schema.Literal("function"),
  name: Schema.String,
  description: Schema.String,
  parameters: Schema.optional(JsonObject),
})

const ToolChoice = Schema.Union([
  Schema.Literals(["auto", "any", "none"]),
  Schema.Struct({
    allowed_tools: Schema.Struct({ mode: Schema.Literal("any"), tools: Schema.Array(Schema.String) }),
  }),
])

const InputStep = Schema.Union([
  Schema.Struct({ type: Schema.Literal("user_input"), content: Schema.Array(Content) }),
  Schema.Struct({ type: Schema.Literal("model_output"), content: Schema.Array(Content) }),
  Schema.Struct({
    type: Schema.Literal("thought"),
    signature: Schema.optional(Schema.String),
    summary: optionalArray(TextPartSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("function_call"),
    id: Schema.String,
    name: Schema.String,
    arguments: Schema.Unknown,
    signature: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("function_result"),
    call_id: Schema.String,
    name: Schema.String,
    result: Schema.Unknown,
    is_error: Schema.optional(Schema.Boolean),
  }),
])

const GenerationConfig = Schema.Struct({
  max_output_tokens: Schema.optional(Schema.Number),
  temperature: Schema.optional(Schema.Number),
  top_p: Schema.optional(Schema.Number),
  stop_sequences: optionalArray(Schema.String),
  tool_choice: Schema.optional(ToolChoice),
})

const GoogleInteractionsBody = Schema.Struct({
  model: Schema.String,
  input: Schema.Array(InputStep),
  stream: Schema.Literal(true),
  // Full-history replay is stateless: never retain provider-side interactions.
  store: Schema.Literal(false),
  system_instruction: Schema.optional(Schema.String),
  tools: optionalArray(FunctionTool),
  generation_config: Schema.optional(GenerationConfig),
})
export type GoogleInteractionsBody = Schema.Schema.Type<typeof GoogleInteractionsBody>
type InputStep = Schema.Schema.Type<typeof InputStep>

// =============================================================================
// Streaming Event Schema
// =============================================================================
const RawUsage = Schema.Struct({
  total_input_tokens: optionalNull(Schema.Number),
  total_cached_tokens: optionalNull(Schema.Number),
  total_output_tokens: optionalNull(Schema.Number),
  total_thought_tokens: optionalNull(Schema.Number),
  total_tokens: optionalNull(Schema.Number),
})
type RawUsage = Schema.Schema.Type<typeof RawUsage>

const OutputStep = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  arguments: Schema.optional(Schema.Unknown),
  signature: Schema.optional(Schema.String),
  summary: optionalArray(TextPartSchema),
  content: optionalArray(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
})
type OutputStep = Schema.Schema.Type<typeof OutputStep>

const Delta = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  // Citation metadata is outside this text surface and carries no tokens.
  Schema.Struct({ type: Schema.Literal("text_annotation_delta") }),
  Schema.Struct({ type: Schema.Literal("arguments_delta"), arguments: Schema.String }),
  Schema.Struct({ type: Schema.Literal("thought_signature"), signature: Schema.String }),
  Schema.Struct({ type: Schema.Literal("thought_summary"), content: TextPartSchema }),
])
type Delta = Schema.Schema.Type<typeof Delta>

const Interaction = Schema.Struct({
  id: Schema.optional(Schema.String),
  status: Schema.String,
  usage: Schema.optional(RawUsage),
  errors: optionalArray(Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.optional(Schema.String) })),
})
type Interaction = Schema.Schema.Type<typeof Interaction>

/**
 * Unknown stream event types are ignored rather than failing the stream: Google
 * adds event kinds without a version bump, and a successful response must not
 * disappear because of one.
 */
const KNOWN_EVENT_TYPES = new Set<string>([
  "step.start",
  "step.delta",
  "step.stop",
  "interaction.created",
  "interaction.status_update",
  "interaction.completed",
  "error",
])
const UnknownEvent = Schema.Struct({
  event_type: Schema.String.check(Schema.makeFilter((type) => !KNOWN_EVENT_TYPES.has(type))),
}).pipe(
  Schema.decodeTo(Schema.Struct({ event_type: Schema.Literal("unknown") }), {
    decode: SchemaGetter.transform(() => ({ event_type: "unknown" as const })),
    encode: SchemaGetter.forbidden(() => "Unknown Google Interactions events are decode-only"),
  }),
)

const GoogleInteractionsEvent = Schema.Union([
  Schema.Struct({ event_type: Schema.Literal("step.start"), index: Schema.Number, step: OutputStep }),
  Schema.Struct({ event_type: Schema.Literal("step.delta"), index: Schema.Number, delta: Delta }),
  Schema.Struct({ event_type: Schema.Literal("step.stop"), index: Schema.Number }),
  Schema.Struct({
    event_type: Schema.Literal("interaction.created"),
    interaction: Schema.Struct({ id: Schema.optional(Schema.String) }),
  }),
  Schema.Struct({
    event_type: Schema.Literal("interaction.status_update"),
    status: Schema.String,
    usage: Schema.optional(RawUsage),
  }),
  Schema.Struct({ event_type: Schema.Literal("interaction.completed"), interaction: Interaction }),
  Schema.Struct({
    event_type: Schema.Literal("error"),
    error: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.optional(Schema.String) })),
    message: Schema.optional(Schema.String),
  }),
  UnknownEvent,
])
type GoogleInteractionsEvent = Schema.Schema.Type<typeof GoogleInteractionsEvent>

interface ParserState {
  readonly lifecycle: Lifecycle.State
  readonly usage?: RawUsage
  readonly steps: Partial<Record<number, OutputStep>>
  readonly tools: ToolStream.State<number>
  readonly hasToolCalls: boolean
}
type StepResult = readonly [ParserState, ReadonlyArray<LLMEvent>]

const NO_EVENTS: StepResult["1"] = []

// =============================================================================
// Request Lowering
// =============================================================================
const googleMetadata = (metadata: Record<string, unknown>): ProviderMetadata => ({ google: metadata })

const mediaContent = Effect.fn("GoogleInteractions.mediaContent")(function* (part: MediaPart) {
  const lowered = yield* ProviderShared.lowerAudioVideoMedia("Google Interactions", media, part)
  return { type: lowered.kind as "audio" | "video", data: lowered.base64, mime_type: lowered.mime }
})

const lowerTool = (tool: ToolDefinition, inputSchema: JsonSchema): Schema.Schema.Type<typeof FunctionTool> => ({
  type: "function",
  name: tool.name,
  description: tool.description,
  parameters: ToolSchemaProjection.openAI(inputSchema),
})

const lowerToolResult = (part: ToolResultPart) => {
  if (part.result.type === "content")
    return part.result.value.map((item: ToolContent) =>
      item.type === "text" ? item.text : `[${item.mime}] ${item.name ?? "attachment"}`,
    )
  if (part.result.type === "error") return { error: String(part.result.value) }
  return part.result.value
}

// Replays history as explicit input steps. Every block maps to exactly one
// step, and media blocks keep their typed audio/video shape so the provider sees
// the same format matrix the capability table advertises.
const lowerMessages = Effect.fn("GoogleInteractions.lowerMessages")(function* (request: LLMRequest) {
  const steps: InputStep[] = []
  for (const message of request.messages) {
    if (message.role === "system") {
      const parts = yield* ProviderShared.systemUpdateText("Google Interactions", message)
      steps.push({ type: "user_input", content: parts.map((part) => ({ type: "text" as const, text: part.text })) })
      continue
    }
    const content: Content[] = []
    const flush = () => {
      if (content.length === 0) return
      steps.push({ type: message.role === "user" ? "user_input" : "model_output", content: content.splice(0) })
    }
    for (const part of message.content) {
      if (part.type === "tool-result") {
        flush()
        steps.push({
          type: "function_result",
          call_id: part.id,
          name: part.name,
          result: lowerToolResult(part),
          is_error: part.result.type === "error" || undefined,
        })
        continue
      }
      if (part.type === "text") {
        content.push({ type: "text", text: part.text })
        continue
      }
      if (part.type === "media") {
        content.push(yield* mediaContent(part))
        continue
      }
      if (message.role !== "assistant")
        return yield* ProviderShared.unsupportedContent("Google Interactions", message.role, ["text", "media"])
      if (part.type === "reasoning") {
        flush()
        steps.push({
          type: "thought",
          signature: signatureOf(part),
          summary: part.text ? [{ type: "text", text: part.text }] : undefined,
        })
        continue
      }
      if (part.type === "tool-call") {
        flush()
        steps.push({
          type: "function_call",
          id: part.id,
          name: part.name,
          arguments: part.input,
          signature: signatureOf(part),
        })
        continue
      }
      return yield* ProviderShared.unsupportedContent("Google Interactions", message.role, [
        "text",
        "media",
        "reasoning",
        "tool-call",
      ])
    }
    flush()
  }
  return steps
})

const signatureOf = (part: ReasoningPart | ToolCallPart) => {
  const value = part.providerMetadata?.google?.thoughtSignature
  return typeof value === "string" ? value : undefined
}

const fromRequest = Effect.fn("GoogleInteractions.fromRequest")(function* (request: LLMRequest) {
  const generation = request.generation
  const toolChoice = request.toolChoice
  return {
    model: request.model.id,
    input: yield* lowerMessages(request),
    stream: true as const,
    store: false as const,
    system_instruction: request.system.length === 0 ? undefined : ProviderShared.joinText(request.system),
    tools:
      request.tools.length === 0
        ? undefined
        : request.tools.map((tool) => lowerTool(tool, ToolSchemaProjection.openAI(tool.inputSchema))),
    generation_config: {
      max_output_tokens: generation?.maxTokens,
      temperature: generation?.temperature,
      top_p: generation?.topP,
      stop_sequences: generation?.stop,
      tool_choice: toolChoice
        ? yield* ProviderShared.matchToolChoice("Google Interactions", toolChoice, {
            auto: () => "auto" as const,
            none: () => "none" as const,
            required: () => "any" as const,
            tool: (name) => ({ allowed_tools: { mode: "any" as const, tools: [name] } }),
          })
        : undefined,
    },
  }
})

// =============================================================================
// Stream Parsing
// =============================================================================
// Google reports an inclusive `total_input_tokens` with a `total_cached_tokens`
// subset and a visible-only `total_output_tokens`; thoughts are reported
// separately. Derive the breakdown the `Usage` invariants require.
const mapUsage = (usage: RawUsage | undefined) => {
  if (!usage) return undefined
  const cached = usage.total_cached_tokens ?? undefined
  const reasoning = usage.total_thought_tokens ?? undefined
  const output =
    usage.total_output_tokens === undefined || usage.total_output_tokens === null
      ? undefined
      : usage.total_output_tokens + (reasoning ?? 0)
  return new Usage({
    inputTokens: usage.total_input_tokens ?? undefined,
    outputTokens: output,
    nonCachedInputTokens: ProviderShared.subtractTokens(usage.total_input_tokens ?? undefined, cached),
    cacheReadInputTokens: cached,
    reasoningTokens: reasoning,
    totalTokens: ProviderShared.totalTokens(usage.total_input_tokens ?? undefined, output, usage.total_tokens ?? undefined),
    providerMetadata: { google: usage },
  })
}

const mapFinishReason = (status: string | undefined, hasToolCalls: boolean): FinishReason => {
  if (status === "requires_action") return "tool-calls"
  if (status === "incomplete") return "length"
  if (status === "completed") return hasToolCalls ? "tool-calls" : "stop"
  return "unknown"
}

const onStart = (state: ParserState, index: number, step: OutputStep): StepResult => {
  const events: LLMEvent[] = []
  const id = String(index)
  const steps = { ...state.steps, [index]: step }
  if (step.type === "thought") {
    let lifecycle = Lifecycle.reasoningStart(state.lifecycle, events, id)
    for (const part of step.summary ?? [])
      lifecycle = Lifecycle.reasoningDelta(lifecycle, events, id, part.text)
    return [{ ...state, lifecycle, steps }, events]
  }
  if (step.type === "model_output") {
    if (step.content?.some((part) => part.text))
      for (const part of step.content)
        if (part.text) return [{ ...state, lifecycle: Lifecycle.textDelta(state.lifecycle, events, id, part.text), steps }, events]
    return [{ ...state, steps }, events]
  }
  if (step.type === "function_call") {
    if (!step.id || !step.name) return [state, events]
    const providerMetadata = googleMetadata({ interactionSignature: step.signature })
    const lifecycle = Lifecycle.stepStart(state.lifecycle, events)
    return [
      {
        ...state,
        lifecycle,
        hasToolCalls: true,
        steps,
        tools: ToolStream.start(state.tools, index, {
          id: step.id,
          name: step.name,
          input: step.arguments === undefined ? "" : JSON.stringify(step.arguments),
          providerMetadata,
        }),
      },
      [...events, LLMEvent.toolInputStart({ id: step.id, name: step.name, providerMetadata })],
    ]
  }
  return [{ ...state, steps }, events]
}

const onDelta = (state: ParserState, index: number, delta: Delta): StepResult => {
  const step = state.steps[index]
  const events: LLMEvent[] = []
  if (delta.type === "text" && step?.type === "model_output")
    return [
      { ...state, lifecycle: Lifecycle.textDelta(state.lifecycle, events, String(index), delta.text) },
      events,
    ]
  if (delta.type === "thought_summary" && step?.type === "thought")
    return [
      {
        ...state,
        lifecycle: Lifecycle.reasoningDelta(state.lifecycle, events, String(index), delta.content.text),
      },
      events,
    ]
  if (delta.type === "thought_signature" && step) {
    const next = { ...step, signature: delta.signature }
    return [{ ...state, steps: { ...state.steps, [index]: next } }, NO_EVENTS]
  }
  if (delta.type === "arguments_delta" && step?.type === "function_call") {
    const result = ToolStream.appendExisting(ADAPTER, state.tools, index, delta.arguments, "Interactions arguments without function call")
    if (ToolStream.isError(result)) return [{ ...state }, NO_EVENTS]
    return [{ ...state, tools: result.tools }, result.events]
  }
  return [state, NO_EVENTS]
}

const onStop = Effect.fn("GoogleInteractions.onStop")(function* (state: ParserState, index: number) {
  const step = state.steps[index]
  if (!step) return [state, NO_EVENTS] satisfies StepResult
  const events: LLMEvent[] = []
  const id = String(index)
  if (step.type === "thought")
    return [
      {
        ...state,
        lifecycle: Lifecycle.reasoningEnd(
          state.lifecycle,
          events,
          id,
          step.signature ? googleMetadata({ thoughtSignature: step.signature }) : undefined,
        ),
      },
      events,
    ] satisfies StepResult
  if (step.type === "model_output")
    return [{ ...state, lifecycle: Lifecycle.textEnd(state.lifecycle, events, id) }, events] satisfies StepResult
  const result = yield* ToolStream.finishAll(ADAPTER, state.tools)
  return [{ ...state, tools: result.tools }, result.events] satisfies StepResult
})

const providerError = (event: GoogleInteractionsEvent, fallback: string) => {
  if (event.event_type !== "error") return LLMEvent.providerError({ message: fallback })
  const message = event.error?.message?.trim() || event.message?.trim() || fallback
  const code = event.error?.code
  return LLMEvent.providerError({
    message: code ? `${code}: ${message}` : message,
    classification: isContextOverflow(message) ? "context-overflow" : undefined,
  })
}

const onCompleted = (state: ParserState, interaction: Interaction): StepResult => {
  const events: LLMEvent[] = []
  const reason = mapFinishReason(interaction.status, state.hasToolCalls)
  const lifecycle = Lifecycle.finish(state.lifecycle, events, {
    reason,
    usage: mapUsage(interaction.usage ?? state.usage),
    providerMetadata: interaction.id ? googleMetadata({ interactionId: interaction.id }) : undefined,
  })
  return [{ ...state, lifecycle }, events]
}

const step = (state: ParserState, event: GoogleInteractionsEvent) => {
  switch (event.event_type) {
    case "step.start":
      return Effect.succeed(onStart(state, event.index, event.step))
    case "step.delta":
      return Effect.succeed(onDelta(state, event.index, event.delta))
    case "step.stop":
      return onStop(state, event.index)
    case "interaction.status_update":
      return Effect.succeed<StepResult>([{ ...state, usage: event.usage ?? state.usage }, NO_EVENTS])
    case "interaction.completed":
      return Effect.succeed(onCompleted(state, event.interaction))
    case "error":
      return Effect.succeed<StepResult>([state, [providerError(event, "Google Interactions stream error")]])
    case "interaction.created":
    case "unknown":
      return Effect.succeed<StepResult>([state, NO_EVENTS])
  }
}

// =============================================================================
// Protocol And Route
// =============================================================================
export const protocol = Protocol.make({
  id: ADAPTER,
  body: {
    schema: GoogleInteractionsBody,
    from: fromRequest,
  },
  stream: {
    event: Protocol.jsonEvent(GoogleInteractionsEvent),
    initial: (): ParserState => ({
      lifecycle: Lifecycle.initial(),
      steps: {},
      tools: ToolStream.empty<number>(),
      hasToolCalls: false,
    }),
    step,
    terminal: (event) => event.event_type === "interaction.completed" || event.event_type === "error",
  },
})

export const route = Route.make({
  id: ADAPTER,
  provider: "google",
  protocol,
  endpoint: Endpoint.path(PATH, { baseURL: DEFAULT_BASE_URL }),
  auth: Auth.none,
  framing: Framing.sse,
})

export * as GoogleInteractions from "./google-interactions"
