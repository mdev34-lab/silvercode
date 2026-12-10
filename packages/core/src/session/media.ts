export * as SessionMedia from "./media"

import { LLMRequest, type ContentPart, type Model, type ToolContent } from "@opencode-ai/llm"
import { Media } from "@opencode-ai/schema/media"
import type { Config } from "../config"
import { Token } from "../util/token"

/**
 * Media lifetime inside one provider request.
 *
 * Two rules run over the lowered `LLMRequest` immediately before it is sent,
 * for every route and every provider:
 *
 * 1. **Capability gate.** A media part whose kind (audio or video) the route's
 *    media adapter cannot carry, or whose MIME the adapter does not implement,
 *    is replaced by a marker. Dropping or forwarding it are both wrong: the
 *    provider either fails the whole request or silently ignores the payload,
 *    and the model would keep talking about a file it never saw.
 * 2. **Rolling budget.** Audio and video are large and rare, so the newest items
 *    stay inside a byte and item budget of their own and older ones are replaced
 *    by the same marker. The cut only moves when a new item pushes the request
 *    past the trigger, so the replaced prefix stays byte-identical between
 *    requests and the provider's prompt cache stays warm.
 *
 * The invariants this module must keep:
 *
 * - It is a pure function of the request and the resolved selection. No session
 *   state, no provider names, no model-name heuristics.
 * - It only *removes* media. It never invents a part, reorders content, or
 *   rewrites text.
 * - Markers are stable strings: the same removal produces the same bytes, so a
 *   marker does not churn the prompt cache or the transcript digest.
 * - Messages and parts without media are returned by identity, so a request
 *   that carries none takes the fast path and no allocation.
 */

/** Why one media part is no longer being sent. */
export type Removal = "unsupported-kind" | "unsupported-format" | "budget"

const note = (media: { mime: string; name?: string }, reason: Removal) => {
  const label = labelOf(media.mime)
  const subject = media.name === undefined ? `this ${label}` : `"${media.name}" (${label})`
  const opener = `[${subject[0]!.toUpperCase()}${subject.slice(1)}`
  if (reason === "unsupported-kind")
    return `${opener} was not sent: the selected model does not accept ${kindOf(media.mime)} input. Do not make claims about its contents. Ask the user to describe it or switch to a model that accepts ${kindOf(media.mime)} input.]`
  if (reason === "unsupported-format")
    return `${opener} was not sent: the selected model does not accept the ${media.mime} format. Do not make claims about its contents. Ask the user to convert it to a supported format.]`
  return `${opener} was removed to reduce the request size and is no longer available. Do not make claims about its contents from memory. If needed, read it again or ask the user to attach it again.]`
}

const kindOf = (mime: string) => (mime.toLowerCase().startsWith("audio/") ? "audio" : "video")

const labelOf = (mime: string) =>
  mime.toLowerCase().startsWith("audio/") ? "audio file" : mime.toLowerCase().startsWith("video/") ? "video" : "attachment"

export interface Budget {
  /** Bytes at which the rolling cut starts; `Infinity` disables the byte arm. */
  readonly triggerBytes: number
  /** Bytes the cut reduces to. */
  readonly targetBytes: number
  /** Items at which the rolling cut starts; `Infinity` disables the item arm. */
  readonly triggerItems: number
  /** Items the cut reduces to. */
  readonly targetItems: number
}

/**
 * Defaults keep a request well under Gemini's 100 MB inline cap together with
 * the image budget, while leaving room for a handful of clips in one turn.
 */
export const DEFAULT_BUDGET: Budget = {
  triggerBytes: 60 * 1024 * 1024,
  targetBytes: 30 * 1024 * 1024,
  triggerItems: 4,
  targetItems: 2,
}

/** Fold the configured `attachments.media` documents into one budget, last-wins. */
export const budget = (documents: readonly Config.Entry[]): Budget =>
  documents
    .filter((entry): entry is Config.Document => entry.type === "document")
    .flatMap((entry) => (entry.info.attachments?.media ? [entry.info.attachments.media] : []))
    .reduce(
      (result, current) => ({
        triggerBytes: current.trigger_bytes ?? result.triggerBytes,
        targetBytes: current.target_bytes ?? result.targetBytes,
        triggerItems: current.trigger_items ?? result.triggerItems,
        targetItems: current.target_items ?? result.targetItems,
      }),
      DEFAULT_BUDGET,
    )

export interface Selection {
  /** What the model advertises it accepts, as the shared media capability flags. */
  readonly capabilities: Media.Capabilities
  readonly adapter: Media.Adapter | undefined
}

/**
 * Resolve what a model can actually read: the catalog's modality claim plus the
 * adapter for the protocol its route speaks. Exactly the two inputs
 * `Media.omni` uses for the tag, so the badge and the runtime agree.
 */
export const selection = (model: Model): Selection => ({
  capabilities: {
    input: {
      audio: model.capabilities?.input?.includes("audio") === true,
      video: model.capabilities?.input?.includes("video") === true,
    },
  },
  adapter: Media.forProtocol(model.route.protocol),
})

/** Inline size of one media payload in the units the budget counts (base64 characters). */
export const bytes = (part: { data: string | Uint8Array }) =>
  typeof part.data === "string"
    ? part.data.startsWith("data:")
      ? (part.data.slice(part.data.indexOf(",") + 1).length)
      : part.data.length
    : Math.ceil(part.data.byteLength / 3) * 4

export interface Result {
  readonly request: LLMRequest
  /** How many parts were replaced with a marker. */
  readonly removed: number
  /** Why each removed part was removed. */
  readonly reasons: Readonly<Record<Removal, number>>
}

/**
 * Apply the capability gate and the rolling budget to one request.
 *
 * `overrides` is used by tests and by learned limits; the configured budget is
 * the default.
 */
export const bound = (request: LLMRequest, selected: Selection, limits: Budget = DEFAULT_BUDGET): Result => {
  const reasons = { "unsupported-kind": 0, "unsupported-format": 0, budget: 0 } as Record<Removal, number>
  const removable = (mime: string): Removal | undefined => {
    const kind = Media.kindOf(mime)
    if (kind === undefined) return undefined
    // Both conditions: the catalog must advertise the kind and the route's
    // adapter must implement it. This is the same rule `Media.omni` applies, so
    // the tag and the runtime can never disagree.
    if (!Media.effective(selected, kind)) return "unsupported-kind"
    if (Media.wireMime(selected.adapter!, kind, mime) === undefined) return "unsupported-format"
    return undefined
  }

  // Pass 1: capability gate, then measure what survives.
  const gated: LLMRequest["messages"] = transform(request.messages, (part) => {
    if (part.type === "media") {
      const reason = removable(part.mediaType)
      if (reason === undefined) return undefined
      reasons[reason]++
      return note({ mime: part.mediaType, name: part.filename }, reason)
    }
    if (part.type !== "tool-result") return undefined
    if (part.result.type !== "content") return undefined
    let replaced = false
    const value = part.result.value.map((item: ToolContent) => {
      if (item.type !== "file") return item
      const reason = removable(item.mime)
      if (reason === undefined) return item
      replaced = true
      reasons[reason]++
      return { type: "text" as const, text: note({ mime: item.mime, name: item.name }, reason) }
    })
    // Tool media whose kind or format the route cannot carry becomes text in the
    // same result, so the tool call stays replayable and the model is told why
    // the file is gone instead of receiving a payload the provider would reject.
    return replaced ? { ...part, result: { ...part.result, value } } : undefined
  }) as LLMRequest["messages"]

  // Pass 2: roll the budget over the survivors. The order is the request order,
  // so "newest" means "last in the conversation".
  const items = measure(gated)
  const cut = items.length === 0 ? 0 : rollingCut(items, limits)
  if (cut === 0) return { request: rebind(request, gated), removed: removed(reasons), reasons }

  let seen = 0
  const bounded = transform(gated, (part) => {
    if (part.type === "media" && isMedia(part.mediaType)) {
      if (seen++ >= cut) return undefined
      reasons.budget++
      return note({ mime: part.mediaType, name: part.filename }, "budget")
    }
    if (part.type !== "tool-result" || part.result.type !== "content") return undefined
    let replaced = false
    const value = part.result.value.map((item: ToolContent): ToolContent => {
      if (item.type !== "file" || !isMedia(item.mime) || seen++ >= cut) return item
      replaced = true
      reasons.budget++
      return { type: "text", text: note({ mime: item.mime, name: item.name }, "budget") }
    })
    return replaced ? { ...part, result: { ...part.result, value } } : undefined
  }) as LLMRequest["messages"]
  return { request: rebind(request, bounded), removed: removed(reasons), reasons }
}

/**
 * The request with new messages, unless the mapping changed nothing — then the
 * original request is returned, so a request without media keeps its identity
 * and no fast path starts allocating.
 */
const rebind = (request: LLMRequest, messages: LLMRequest["messages"]) =>
  messages === request.messages ? request : LLMRequest.update(request, { messages })

const isMedia = (mime: string) => Media.kindOf(mime) !== undefined

const removed = (reasons: Record<Removal, number>) =>
  reasons["unsupported-kind"] + reasons["unsupported-format"] + reasons.budget

/**
 * The number of leading audio/video items the budget drops.
 *
 * Replaying the items in order, the cut advances only once the payload passes
 * the trigger, and then all the way down to the target. Between cuts the same
 * prefix is dropped, so a request that already paid for a cut does not pay for
 * a different one on the next turn.
 */
const rollingCut = (items: ReadonlyArray<number>, limits: Budget) => {
  let cut = 0
  let kept = 0
  let count = 0
  for (const size of items) {
    kept += size
    count++
    if (kept <= limits.triggerBytes && count <= limits.triggerItems) continue
    // Keep only the newest window: drop from the front until both arms fit the
    // target, and never drop the item being added.
    while (count > 1 && (kept > limits.targetBytes || count > limits.targetItems)) {
      kept -= items[cut]!
      count--
      cut++
    }
  }
  return cut
}

const measure = (messages: LLMRequest["messages"]) => {
  const items: number[] = []
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media" && isMedia(part.mediaType)) items.push(bytes(part))
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file" && isMedia(item.mime)) items.push(bytes({ data: item.uri }))
      }
    }
  }
  return items
}

/**
 * Replace media parts as decided by `replace`.
 *
 * Content without changes is returned by identity. `replace` returns `undefined`
 * to keep the part, or a text part to substitute for it.
 */
/**
 * Map the parts of every message. A string replacement becomes a text part; any
 * other value is used as the new part. Returning `undefined` keeps the part, and
 * a message whose parts are unchanged is returned by identity.
 */
const transform = (
  messages: LLMRequest["messages"],
  replace: (part: ContentPart) => string | ContentPart | undefined,
): LLMRequest["messages"] => {
  let changed = false
  const next = messages.map((message) => {
    let touched = false
    const content = message.content.map((part) => {
      const replacement = replace(part)
      if (replacement === undefined) return part
      touched = true
      return typeof replacement === "string" ? { type: "text" as const, text: replacement } : replacement
    })
    if (!touched) return message
    changed = true
    return { ...message, content }
  })
  return changed ? next : messages
}

// =============================================================================
// Media-aware sizing
// =============================================================================
// Images and PDFs cost roughly what the provider charges for one page or frame;
// audio and video are priced by their payload, which is what the provider bills
// and what makes them the largest thing in a request by far. Counting base64
// characters as text at 4 characters per token would overstate a clip by more
// than an order of magnitude, so media parts are priced here instead of by
// serialized length.
export const IMAGE_TOKENS = 1_500
export const PDF_TOKENS = 2_000
export const VIDEO_BASE64_PER_TOKEN = 500
export const AUDIO_BASE64_PER_TOKEN = 650

/** Estimated prompt tokens one media part costs. */
export const estimate = (mime: string, base64Length: number) => {
  const type = mime.toLowerCase()
  if (type.startsWith("image/")) return IMAGE_TOKENS
  if (type === "application/pdf") return PDF_TOKENS
  if (type.startsWith("video/"))
    return Math.max(IMAGE_TOKENS, Math.ceil(base64Length / VIDEO_BASE64_PER_TOKEN))
  if (type.startsWith("audio/")) return Math.ceil(base64Length / AUDIO_BASE64_PER_TOKEN)
  return 0
}

/** Prompt tokens one lowered `LLMRequest` part costs, media included. */
export const estimatePart = (part: ContentPart): number => {
  if (part.type === "media") return estimate(part.mediaType, bytes(part))
  if (part.type === "text" || part.type === "reasoning") return Token.estimate(part.text)
  if (part.type === "tool-call") return Token.estimate(part.name + (JSON.stringify(part.input) ?? ""))
  if (part.type !== "tool-result") return 0
  if (part.result.type !== "content") {
    const value = part.result.value
    return Token.estimate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
  }
  return part.result.value.reduce(
    (sum: number, item: ToolContent) =>
      sum + (item.type === "text" ? Token.estimate(item.text) : estimate(item.mime, item.uri.length)),
    0,
  )
}
