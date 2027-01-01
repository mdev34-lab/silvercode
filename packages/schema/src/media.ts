export * as Media from "./media"

/**
 * Provider-independent media capability contract.
 *
 * A wire protocol only processes the media kinds it actually implements. The
 * tables below are the single source of truth for that fact: protocol lowering
 * validates against them, and UI capability badges resolve with them, so the
 * two cannot disagree about whether audio or video really works.
 *
 * This module is pure data and pure functions. It performs no I/O and knows
 * nothing about provider names — only about the wire family a model is reached
 * through (`npm`) and the protocol id a route declares.
 */

export type Kind = "audio" | "video"

export type Input = "audio" | "video"

export interface Adapter {
  /** Stable adapter id, also used as the protocol id for native routes. */
  readonly id: string
  /** Wire MIME types this adapter can lower to the provider, by kind. */
  readonly input: Readonly<Record<Kind, ReadonlyArray<string>>>
}

const none: ReadonlyArray<string> = []

/**
 * Google Gemini `generateContent`. Accepts inline audio and video parts.
 * Verified against the documented file-input MIME list for the Gemini API.
 */
export const geminiGenerateContent: Adapter = {
  id: "gemini-generate-content",
  input: {
    audio: [
      "audio/wav",
      "audio/wave",
      "audio/x-wav",
      "audio/mp3",
      "audio/mpeg",
      "audio/aiff",
      "audio/x-aiff",
      "audio/aac",
      "audio/ogg",
      "audio/flac",
      "audio/x-flac",
      "audio/m4a",
      "audio/mp4",
      "audio/x-m4a",
      "audio/opus",
      "audio/l16",
      "audio/alaw",
      "audio/mulaw",
      "audio/webm",
    ],
    video: [
      "video/mp4",
      "video/mpeg",
      "video/mpg",
      "video/quicktime",
      "video/mov",
      "video/avi",
      "video/x-msvideo",
      "video/x-flv",
      "video/webm",
      "video/wmv",
      "video/x-ms-wmv",
      "video/3gpp",
    ],
  },
}

/**
 * Google Gemini Interactions (`POST /interactions`). Same documented media
 * families as generateContent, expressed as typed `audio`/`video` content
 * blocks instead of `inlineData`.
 */
export const googleInteractions: Adapter = {
  id: "google-interactions",
  input: geminiGenerateContent.input,
}

/**
 * OpenAI Chat Completions. The wire format only carries `input_audio` with a
 * `wav` or `mp3` format; no video content part exists. Any other audio MIME is
 * rejected rather than forwarded as an unknown format.
 */
export const openaiChat: Adapter = {
  id: "openai-chat",
  input: {
    audio: ["audio/wav", "audio/mp3", "audio/mpeg"],
    video: none,
  },
}

/**
 * OpenAI Responses. Accepts image and PDF `input_file` parts only; audio and
 * video are not implemented by the API or by the SDK lowering.
 */
export const openaiResponses: Adapter = {
  id: "openai-responses",
  input: { audio: none, video: none },
}

/** Anthropic Messages: image and PDF document blocks; no audio or video. */
export const anthropicMessages: Adapter = {
  id: "anthropic-messages",
  input: { audio: none, video: none },
}

/** Bedrock Converse: image and document blocks; no audio or video. */
export const bedrockConverse: Adapter = {
  id: "bedrock-converse",
  input: { audio: none, video: none },
}

const adapters: Readonly<Record<string, Adapter>> = {
  [geminiGenerateContent.id]: geminiGenerateContent,
  [googleInteractions.id]: googleInteractions,
  [openaiChat.id]: openaiChat,
  [openaiResponses.id]: openaiResponses,
  [anthropicMessages.id]: anthropicMessages,
  [bedrockConverse.id]: bedrockConverse,
}

/** Resolve an adapter by id. Unknown protocols claim no media support. */
export const adapter = (id: string | undefined): Adapter | undefined => (id === undefined ? undefined : adapters[id])

/** Protocol id → adapter id. Route protocols that share a wire family share an adapter. */
const protocolAdapters: Readonly<Record<string, string>> = {
  "gemini-generate-content": geminiGenerateContent.id,
  gemini: geminiGenerateContent.id,
  "google-interactions": googleInteractions.id,
  "openai-chat": openaiChat.id,
  "openai-compatible-chat": openaiChat.id,
  "openrouter-chat": openaiChat.id,
  "openai-responses": openaiResponses.id,
  "openai-responses-websocket": openaiResponses.id,
  "anthropic-messages": anthropicMessages.id,
  "bedrock-converse": bedrockConverse.id,
}

export const forProtocol = (protocol: string | undefined): Adapter | undefined =>
  adapter(protocol === undefined ? undefined : protocolAdapters[protocol])

/**
 * AI SDK package → adapter id. The package names the wire family a model is
 * reached through, which is exactly what decides media support. A package that
 * is absent from this table claims no media support.
 */
const packageAdapters: Readonly<Record<string, string>> = {
  "@ai-sdk/google": geminiGenerateContent.id,
  "@ai-sdk/google-vertex": geminiGenerateContent.id,
  "@ai-sdk/openai": openaiResponses.id,
  "@ai-sdk/openai-compatible": openaiChat.id,
  "@ai-sdk/anthropic": anthropicMessages.id,
  "@ai-sdk/amazon-bedrock": bedrockConverse.id,
  "@openrouter/ai-sdk-provider": openaiChat.id,
  "@ai-sdk/azure": openaiResponses.id,
}

export const forPackage = (npm: string | undefined): Adapter | undefined =>
  adapter(npm === undefined ? undefined : packageAdapters[npm])

/** Whether an adapter implements any payload for `kind`. */
export const supportsAny = (value: Adapter | undefined, kind: Kind) =>
  value !== undefined && value.input[kind].length > 0

/** The wire MIME an adapter will actually send for a declared MIME, or `undefined` if unsupported. */
export const wireMime = (value: Adapter, kind: Kind, mime: string): string | undefined => {
  const normalized = mime.split(";", 1)[0]!.trim().toLowerCase()
  if (!value.input[kind].includes(normalized)) return undefined
  return canonical(value.id, kind, normalized)
}

/**
 * Documented aliases collapse to the MIME the provider documents. Google lists
 * `audio/m4a` and `video/quicktime`/`video/avi`/`video/wmv`, so common
 * alternative spellings are normalized before the request is built.
 */
const canonical = (adapterID: string, kind: Kind, mime: string) => {
  if (kind === "audio") {
    if (mime === "audio/wave" || mime === "audio/x-wav") return "audio/wav"
    if (mime === "audio/x-aiff") return "audio/aiff"
    if (mime === "audio/x-flac") return "audio/flac"
    if (adapterID === googleInteractions.id || adapterID === geminiGenerateContent.id) {
      if (mime === "audio/mp4" || mime === "audio/x-m4a") return "audio/m4a"
    }
    return mime
  }
  if (adapterID === googleInteractions.id || adapterID === geminiGenerateContent.id) {
    if (mime === "video/mov") return "video/quicktime"
    if (mime === "video/x-msvideo") return "video/avi"
    if (mime === "video/x-ms-wmv") return "video/wmv"
    if (mime === "video/mpg") return "video/mpeg"
  }
  return mime
}

/** The media kind a MIME names, or `undefined` for non-media or unrecognized types. */
export const kindOf = (mime: string): Kind | undefined => {
  const normalized = mime.split(";", 1)[0]!.trim().toLowerCase()
  if (normalized.startsWith("audio/")) return "audio"
  if (normalized.startsWith("video/")) return "video"
  return undefined
}

export interface Capabilities {
  readonly input?: { readonly audio?: boolean; readonly video?: boolean }
}

export interface ModelLike {
  readonly capabilities?: Capabilities
  readonly api?: { readonly npm?: string }
}

export interface Selection {
  readonly capabilities: Capabilities
  readonly adapter: Adapter | undefined
}

/**
 * Resolve effective media selection for a model. `capabilities.input.audio`
 * alone is a catalog claim: without an adapter that can carry the payload, the
 * route cannot actually read audio.
 */
export const selection = (model: ModelLike | undefined | null): Selection => ({
  capabilities: model?.capabilities ?? {},
  adapter: forPackage(model?.api?.npm),
})

const advertised = (capabilities: Capabilities, kind: Kind) =>
  kind === "audio" ? capabilities.input?.audio === true : capabilities.input?.video === true

/** Whether `kind` input is advertised by the model *and* implemented by the route adapter. */
export const effective = (value: Selection, kind: Kind) =>
  advertised(value.capabilities, kind) && supportsAny(value.adapter, kind)

/** Effective audio-input support — the `omni` capability. Video alone never qualifies. */
export const omni = (model: ModelLike | undefined | null) => effective(selection(model), "audio")

/**
 * Effective video-input support, by the same two-condition rule as `omni`.
 * Kept beside it so callers never invent a third rule.
 */
export const video = (model: ModelLike | undefined | null) => effective(selection(model), "video")

export const allMimes = (): ReadonlyArray<string> =>
  Array.from(
    new Set(
      Object.values(adapters).flatMap((value) => [...value.input.audio, ...value.input.video]),
    ),
  )
