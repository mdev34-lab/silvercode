import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3Middleware,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { isRecord } from "@/util/record"

type Segment =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: string }

const THINK_OPEN = "<think>"
const THINK_CLOSE = "</think>"
const TOOL_CALL_OPEN = "<tool_call>"
const TOOL_CALL_CLOSE = "</tool_call>"
const ARG_KEY_OPEN = "<arg_key>"
const ARG_KEY_CLOSE = "</arg_key>"
const ARG_VALUE_OPEN = "<arg_value>"
const ARG_VALUE_CLOSE = "</arg_value>"

type Counter = { next: number }

// Some Pollinations backends (observed: GLM-5.3-Flash-T, GPT-6-Luna via Poe)
// return reasoning and tool calls as plain text: <think>...</think> blocks
// followed by {"name":"tool","arguments":{...}} or {"name":null,"message":"..."}
// envelopes. This middleware promotes that protocol to native reasoning and
// tool-call content so the agent loop actually executes the calls.
//
// Scoping is anchored and deterministic: content is protocol only when it
// STARTS (after whitespace) with a think block or an envelope-shaped object.
// Text that merely quotes a think block or envelope-shaped JSON anywhere
// else, including documentation examples naming offered tools, is always
// preserved as ordinary text and never executed.
//
// Robustness rules (regressions fixed from the first version):
// - An unterminated leading think block is salvaged as reasoning instead of
//   throwing and killing the turn.
// - An envelope naming a tool that was not offered is demoted to visible
//   text instead of throwing and killing the turn.
// - Plain text streams live instead of being buffered until the stream ends,
//   and protocol reasoning is emitted as soon as its think block closes.
// - Both observed envelope dialects decode: parameters nested under
//   "arguments" and the flat form {"name":"shell","command":"pwd"} seen
//   when the real agent loop drives these backends. Because the flat shape
//   collides with ordinary JSON data, flat envelopes additionally qualify
//   against the offered tool's input schema (see flatInputQualifies); a
//   leading JSON object that names an offered tool but does not match its
//   parameters stays visible text. Remaining ambiguity: JSON data that does
//   carry the tool's declared parameters is indistinguishable from an
//   intended call, on either dialect — that class is inherent to a
//   text-envelope protocol and stays accepted.
// - The serialized assistant-message dialect observed from GPT-6-Luna
//   (2026-11-27, real TUI): the model emits a whole assistant message as
//   raw JSON text —
//   {"tool_calls":[{"id":"...","type":"function","function":{"name":"read",
//   "arguments":"<json string>"}}],"role":"assistant","content":"..."} or
//   with "reasoning_content" instead. The observed call ids match this
//   middleware's own generated-id prefix, consistent with the model
//   echoing serialized history. Promotion is strict: only those observed
//   sibling keys, role absent or "assistant", every call an offered tool
//   whose arguments decode to an object consistent with that tool's input
//   schema (the flat dialect's shape gate); echoed call ids are discarded
//   in favor of fresh ones. Anything else stays visible text.
//   Observed 2026-11-28 (same model, real TUI): the same dialect with
//   "tool_calls" echoed as one bare object instead of an array, and a
//   separate XML dialect — <tool_call>name<arg_key>k</arg_key>
//   <arg_value>v</arg_value></tool_call>. Both promote under the same
//   anchor and gates; see decodeXmlToolCall for the value-typing rule.
//   Envelopes that follow prose stay ordinary text under the anchor, so a
//   reply that leads with an explanation and then shows a tool_call block
//   is preserved verbatim rather than executed.
export function parsePollinationsProtocol(
  content: string,
  options: LanguageModelV3CallOptions,
  counter: Counter = { next: 0 },
): Segment[] {
  const tools = new Map(
    options.tools?.filter((tool) => tool.type === "function").map((tool) => [tool.name, tool.inputSchema] as const),
  )
  const start = content.search(/\S/)
  if (start < 0) return [{ type: "text", text: content }]
  if (!content.startsWith(THINK_OPEN, start) && !content.startsWith(TOOL_CALL_OPEN, start)) {
    if (content[start] !== "{") return [{ type: "text", text: content }]
    const scan = scanJSONObject(content, start)
    if (scan.status !== "complete" || !isEnvelopeShape(scan.value)) return [{ type: "text", text: content }]
  }

  const segments: Segment[] = []
  let cursor = start

  while (cursor < content.length) {
    if (content.startsWith(THINK_OPEN, cursor)) {
      const end = content.indexOf(THINK_CLOSE, cursor + THINK_OPEN.length)
      if (end < 0) {
        // Salvage: truncated reasoning still reaches the user as reasoning.
        segments.push({ type: "reasoning", text: content.slice(cursor + THINK_OPEN.length) })
        cursor = content.length
        continue
      }
      segments.push({ type: "reasoning", text: content.slice(cursor + THINK_OPEN.length, end) })
      cursor = end + THINK_CLOSE.length
      continue
    }

    if (content.startsWith(TOOL_CALL_OPEN, cursor)) {
      const decoded = decodeXmlToolCall(content, cursor, tools, counter, true)
      if (decoded.status === "ok") {
        segments.push(decoded.segment)
        cursor = decoded.end
        continue
      }
      if (decoded.status === "incomplete") {
        // Truncated envelope at the end: keep the remainder visible as text.
        segments.push({ type: "text", text: content.slice(cursor) })
        cursor = content.length
        continue
      }
      // A malformed or disqualified envelope demotes to visible text: it
      // never executes and never becomes a tool error. Resync at the next
      // envelope so one bad call does not hide later well-formed ones.
      const next = content.indexOf(TOOL_CALL_OPEN, cursor + TOOL_CALL_OPEN.length)
      segments.push({ type: "text", text: content.slice(cursor, next < 0 ? content.length : next) })
      cursor = next < 0 ? content.length : next
      continue
    }

    if (content[cursor] === "{") {
      const scan = scanJSONObject(content, cursor)
      if (scan.status === "complete") {
        const envelope = decodeEnvelope(scan.value, tools, counter)
        if (envelope) {
          segments.push(...envelope)
          cursor = scan.end
          continue
        }
        // A complete non-envelope object (or a demoted unknown-tool envelope)
        // is ordinary output. Consume it as a unit so protocol-shaped objects
        // nested inside it cannot be promoted.
        segments.push({ type: "text", text: content.slice(cursor, scan.end) })
        cursor = scan.end
        continue
      }
      if (scan.status === "incomplete") {
        // Truncated object at the end: keep the remainder visible as text.
        segments.push({ type: "text", text: content.slice(cursor) })
        cursor = content.length
        continue
      }
    }

    const startOfText = cursor
    cursor++
    while (
      cursor < content.length &&
      !content.startsWith(THINK_OPEN, cursor) &&
      !content.startsWith(TOOL_CALL_OPEN, cursor) &&
      content[cursor] !== "{"
    )
      cursor++
    segments.push({ type: "text", text: content.slice(startOfText, cursor) })
  }

  return coalesce(segments).reduce<Segment[]>((result, segment) => {
    if (segment.type !== "text") return [...result, segment]
    const text = segment.text.trim()
    return text ? [...result, { ...segment, text }] : result
  }, [])
}

export const pollinationsProtocolMiddleware: LanguageModelV3Middleware = {
  specificationVersion: "v3",
  async wrapGenerate(options) {
    const result = await options.doGenerate()
    const counter: Counter = { next: 0 }
    let sawToolCall = false
    const content = result.content.flatMap((part) => {
      if (part.type !== "text") return [part]
      const segments = parsePollinationsProtocol(part.text, options.params, counter)
      segments.forEach((segment) => {
        if (segment.type === "tool-call") sawToolCall = true
      })
      return toContent(segments)
    })
    // The mapped content is returned even without a tool call so reasoning
    // and answer envelopes are still decoded; only the finishReason differs.
    return {
      ...result,
      content,
      finishReason: sawToolCall ? { unified: "tool-calls", raw: result.finishReason.raw } : result.finishReason,
    }
  },

  async wrapStream(options) {
    const result = await options.doStream()
    return { ...result, stream: transformStream(result.stream, options.params) }
  },
}

function transformStream(stream: ReadableStream<LanguageModelV3StreamPart>, options: LanguageModelV3CallOptions) {
  const reader = stream.getReader()
  const counter: Counter = { next: 0 }
  const tools = new Map(
    options.tools?.filter((tool) => tool.type === "function").map((tool) => [tool.name, tool.inputSchema] as const),
  )
  let partCounter = 0
  let sawToolCall = false
  let emitted = false

  function out(
    controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
    part: LanguageModelV3StreamPart,
  ) {
    emitted = true
    controller.enqueue(part)
  }

  // Per upstream text part state.
  let textID: string | undefined
  let started = false // the real text-start was forwarded (plain mode)
  let mode: "undecided" | "plain" | "protocol" = "undecided"
  let pending = ""
  let openText: string | undefined // synthetic text part currently open (protocol mode)

  const newPartId = (kind: string) => `pollinations-${kind}-${partCounter++}`

  function openTextPart(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    if (openText) return
    openText = newPartId("text")
    out(controller, { type: "text-start", id: openText } as LanguageModelV3StreamPart)
  }

  function closeTextPart(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    if (!openText) return
    out(controller, { type: "text-end", id: openText } as LanguageModelV3StreamPart)
    openText = undefined
  }

  function emitTextDelta(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, delta: string) {
    if (!delta) return
    openTextPart(controller)
    out(controller, { type: "text-delta", id: openText, delta } as LanguageModelV3StreamPart)
  }

  function emitSegment(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, segment: Segment) {
    closeTextPart(controller)
    if (segment.type === "tool-call") {
      sawToolCall = true
      out(controller, segment)
      return
    }
    const id = newPartId(segment.type)
    out(controller, { type: `${segment.type}-start`, id } as LanguageModelV3StreamPart)
    out(controller, { type: `${segment.type}-delta`, id, delta: segment.text } as LanguageModelV3StreamPart)
    out(controller, { type: `${segment.type}-end`, id } as LanguageModelV3StreamPart)
  }

  // Emit every element of pending that is complete; hold the undecidable tail.
  // Mirrors parsePollinationsProtocol's scan so stream and generate classify
  // identically. With flush, the remainder is forced out (salvage rules).
  function processProtocol(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, flush: boolean) {
    while (pending.length > 0) {
      if (pending.startsWith(THINK_OPEN)) {
        const end = pending.indexOf(THINK_CLOSE, THINK_OPEN.length)
        if (end < 0) {
          if (!flush) return
          emitSegment(controller, { type: "reasoning", text: pending.slice(THINK_OPEN.length) })
          pending = ""
          return
        }
        emitSegment(controller, { type: "reasoning", text: pending.slice(THINK_OPEN.length, end) })
        pending = pending.slice(end + THINK_CLOSE.length)
        continue
      }
      if (pending.startsWith(TOOL_CALL_OPEN)) {
        const decoded = decodeXmlToolCall(pending, 0, tools, counter, flush)
        if (decoded.status === "ok") {
          emitSegment(controller, decoded.segment)
          pending = pending.slice(decoded.end)
          continue
        }
        if (decoded.status === "incomplete") {
          if (!flush) return
          // Truncated envelope at stream end: keep it visible as text.
          emitTextDelta(controller, pending)
          pending = ""
          return
        }
        // Malformed or disqualified: demote only this envelope and resync at
        // the next one, so later well-formed calls still promote. A partial
        // opening tag at the tail is held back, never emitted as text.
        let next = -1
        for (let k = TOOL_CALL_OPEN.length; k < pending.length; k++) {
          if (pending[k] === "<" && TOOL_CALL_OPEN.startsWith(pending.slice(k, k + TOOL_CALL_OPEN.length))) {
            next = k
            break
          }
        }
        if (next < 0) {
          emitTextDelta(controller, pending)
          pending = ""
          return
        }
        const partial = next + TOOL_CALL_OPEN.length > pending.length
        emitTextDelta(controller, pending.slice(0, next))
        pending = pending.slice(next)
        if (partial && !flush) return
        continue
      }
      if (pending[0] === "<") {
        // A "<" that cannot start a think or tool_call block is ordinary text.
        if (THINK_OPEN.startsWith(pending) || TOOL_CALL_OPEN.startsWith(pending)) {
          if (!flush) return
          emitTextDelta(controller, pending)
          pending = ""
          return
        }
        emitTextDelta(controller, "<")
        pending = pending.slice(1)
        continue
      }
      if (pending[0] === "{") {
        const scan = scanJSONObject(pending, 0)
        if (scan.status === "incomplete" && !flush) return
        if (scan.status === "complete") {
          const envelope = decodeEnvelope(scan.value, tools, counter)
          if (envelope) {
            envelope.forEach((segment) => emitSegment(controller, segment))
          } else {
            emitTextDelta(controller, pending.slice(0, scan.end))
          }
          pending = pending.slice(scan.end)
          continue
        }
        // Malformed or truncated-at-flush object: keep it visible as text.
        emitTextDelta(controller, pending)
        pending = ""
        return
      }
      // Text run: everything up to the next element candidate.
      let i = 0
      while (i < pending.length && pending[i] !== "<" && pending[i] !== "{") i++
      let run = pending.slice(0, i)
      pending = pending.slice(i)
      if (flush) {
        // The batch parse trims text segments; match that at part end.
        run = run.replace(/^\s+/, "").replace(/\s+$/, "")
      } else {
        // Hold trailing whitespace so text segments stay trimmed like the
        // batch parse; it is dropped if an element follows.
        const trimmed = run.replace(/\s+$/, "")
        pending = run.slice(trimmed.length) + pending
        run = trimmed
      }
      if (run) emitTextDelta(controller, run)
      if (pending === "") return
      if (pending.trim() === "") {
        // Only held whitespace remains: wait for the next delta to learn
        // whether it is interior spacing or boundary trim.
        if (flush) pending = ""
        return
      }
      if (run === "") {
        // The run was pure whitespace before an element: boundary trim,
        // which the batch parse drops with the segment ends.
        pending = pending.replace(/^\s+/, "")
      }
      // Whitespace followed by more text stays: it is interior spacing.
      continue
    }
  }

  function startPlain(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    if (!started && textID) {
      out(controller, { type: "text-start", id: textID } as LanguageModelV3StreamPart)
      started = true
    }
    if (pending) {
      out(controller, { type: "text-delta", id: textID, delta: pending } as LanguageModelV3StreamPart)
      pending = ""
    }
  }

  // Decide plain vs protocol from the first non-whitespace content. The rule
  // is the anchored one from parsePollinationsProtocol, so both paths agree.
  function decide(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, flush: boolean) {
    const trimmed = pending.trimStart()
    if (trimmed === "") {
      if (!flush) return
      mode = "plain"
      startPlain(controller)
      return
    }
    if (trimmed.startsWith(THINK_OPEN) || trimmed.startsWith(TOOL_CALL_OPEN)) {
      mode = "protocol"
      pending = trimmed
      processProtocol(controller, flush)
      return
    }
    if (THINK_OPEN.startsWith(trimmed) || TOOL_CALL_OPEN.startsWith(trimmed)) {
      if (!flush) return
      mode = "plain"
      startPlain(controller)
      return
    }
    if (trimmed[0] === "{") {
      const scan = scanJSONObject(trimmed, 0)
      if (scan.status === "incomplete" && !flush) return
      if (scan.status === "complete" && isEnvelopeShape(scan.value)) {
        mode = "protocol"
        pending = trimmed
        processProtocol(controller, flush)
        return
      }
      mode = "plain"
      startPlain(controller)
      return
    }
    mode = "plain"
    startPlain(controller)
  }

  function finishText(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) {
    if (mode === "undecided") decide(controller, true)
    if (mode === "protocol") {
      processProtocol(controller, true)
      closeTextPart(controller)
      // The real text wrappers are swallowed in protocol mode; the synthetic
      // parts above carry the content in clean sequential order.
    } else if (textID) {
      startPlain(controller)
      out(controller, { type: "text-end", id: textID } as LanguageModelV3StreamPart)
    }
    textID = undefined
    started = false
    mode = "undecided"
    pending = ""
  }

  return new ReadableStream<LanguageModelV3StreamPart>({
    async pull(controller) {
      emitted = false
      while (true) {
        const item = await reader.read()
        if (item.done) {
          if (textID) finishText(controller)
          controller.close()
          return
        }
        const part = item.value
        if (part.type === "text-start") {
          // Held until the mode resolves so protocol content never nests
          // synthetic parts inside the real text part.
          textID = part.id
          mode = "undecided"
          pending = ""
          started = false
          continue
        }
        if (part.type === "text-delta" && part.id === textID) {
          if (mode === "plain") {
            out(controller, part)
            return
          }
          pending += part.delta
          if (mode === "undecided") decide(controller, false)
          else processProtocol(controller, false)
          if (emitted) return
          continue
        }
        if (part.type === "text-end" && part.id === textID) {
          finishText(controller)
          if (emitted) return
          continue
        }
        if (part.type === "finish") {
          if (textID) finishText(controller)
          out(controller, {
            ...part,
            finishReason: sawToolCall ? { unified: "tool-calls", raw: part.finishReason.raw } : part.finishReason,
          })
          sawToolCall = false
          return
        }
        if (part.type === "tool-call") sawToolCall = true
        out(controller, part)
        return
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

function toContent(segments: Segment[]): LanguageModelV3Content[] {
  return segments.map((segment) => segment)
}

// Serialized assistant-message shape: "tool_calls" as an array of
// OpenAI-style function calls, or — observed 2026-11-28 from GPT-6-Luna in
// the real TUI — a single call echoed as one bare object, normalized here
// to a one-element list. Shape check only; decodeToolCallsEnvelope applies
// the strict sibling-key, role, offered-tool, and arguments gates.
function toolCallEntries(value: Record<string, unknown>): unknown[] | undefined {
  const raw = value.tool_calls
  if (Array.isArray(raw)) return raw.length > 0 ? raw : undefined
  if (isRecord(raw)) return [raw]
  return undefined
}

function isToolCallsShape(value: Record<string, unknown>): boolean {
  const calls = toolCallEntries(value)
  return calls !== undefined && calls.every(isFunctionCallShape)
}

function isFunctionCallShape(value: unknown): boolean {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.some((key) => key !== "id" && key !== "type" && key !== "function")) return false
  if ("id" in value && typeof value.id !== "string") return false
  if ("type" in value && value.type !== "function") return false
  if (!isRecord(value.function)) return false
  const fn = value.function
  if (typeof fn.name !== "string") return false
  return typeof fn.arguments === "string" || isRecord(fn.arguments)
}

function isEnvelopeShape(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (isToolCallsShape(value)) return true
  if (!("name" in value)) return false
  const keys = Object.keys(value).sort().join(",")
  if (value.name === null && keys === "message,name" && typeof value.message === "string") return true
  if (typeof value.name !== "string") return false
  if (keys === "arguments,name") return isRecord(value.arguments)
  // Flat dialect observed in the real agent loop (e.g. GLM calling shell):
  // {"name":"shell","command":"pwd"} instead of nesting under "arguments".
  return !("arguments" in value)
}

function decodeEnvelope(value: unknown, tools: Map<string, unknown>, counter: Counter): Segment[] | undefined {
  if (!isEnvelopeShape(value)) return undefined
  if (isRecord(value) && isToolCallsShape(value)) return decodeToolCallsEnvelope(value, tools, counter)
  const record = value as { name: string | null; message?: string; arguments?: unknown }
  if (record.name === null) return [{ type: "text", text: record.message as string }]
  if (!tools.has(record.name)) {
    // Demote: an envelope for a tool that was not offered stays visible as
    // text instead of erroring the turn or executing by accident.
    return undefined
  }
  // Nested dialect passes "arguments" through; the flat dialect collects
  // every key except "name" as the call input.
  if ("arguments" in record) {
    return [
      {
        type: "tool-call",
        toolCallId: `pollinations-call-${counter.next++}`,
        toolName: record.name,
        input: JSON.stringify(record.arguments),
      },
    ]
  }
  // The flat shape {"name": string, ...params} also matches ordinary JSON
  // data, so it promotes only when the collected keys are compatible with
  // the offered tool's input schema. A mismatch demotes the envelope to
  // visible text: it never executes and never becomes a tool error.
  if (!flatInputQualifies(record, tools.get(record.name))) return undefined
  return [
    {
      type: "tool-call",
      toolCallId: `pollinations-call-${counter.next++}`,
      toolName: record.name,
      input: flatArgumentsInput(record),
    },
  ]
}

// Decodes the serialized assistant-message dialect. Strict gates beyond the
// shape check: only the observed sibling keys (role/content/
// reasoning_content), role absent or "assistant", content null or string,
// every call naming an offered tool, and arguments decodable as JSON when
// they arrive as the conventional string. One failure demotes the whole
// envelope to visible text: it never partially executes.
function decodeToolCallsEnvelope(
  record: Record<string, unknown>,
  tools: Map<string, unknown>,
  counter: Counter,
): Segment[] | undefined {
  const keys = Object.keys(record)
  if (keys.some((key) => key !== "tool_calls" && key !== "role" && key !== "content" && key !== "reasoning_content")) {
    return undefined
  }
  if ("role" in record && record.role !== "assistant") return undefined
  if ("content" in record && record.content !== null && typeof record.content !== "string") return undefined
  if ("reasoning_content" in record && typeof record.reasoning_content !== "string") return undefined
  const segments: Segment[] = []
  if (typeof record.reasoning_content === "string" && record.reasoning_content.trim()) {
    segments.push({ type: "reasoning", text: record.reasoning_content.trim() })
  }
  if (typeof record.content === "string" && record.content.trim()) {
    segments.push({ type: "text", text: record.content.trim() })
  }
  for (const call of toolCallEntries(record) as Array<{ function: { name: string; arguments: unknown } }>) {
    const fn = call.function
    if (!tools.has(fn.name)) return undefined
    let parsed: unknown
    if (typeof fn.arguments === "string") {
      try {
        parsed = JSON.parse(fn.arguments)
      } catch {
        return undefined
      }
    } else {
      parsed = fn.arguments
    }
    // Arguments must decode to an object consistent with the offered tool's
    // input schema — the same shape gate the flat dialect applies. A
    // decodable-but-mismatched payload is JSON data, not a call, and stays
    // visible text.
    if (!isRecord(parsed) || !inputQualifies(Object.keys(parsed), tools.get(fn.name))) return undefined
    // Echoed ids are discarded: they can collide with ids this middleware
    // already assigned to earlier promoted calls in the same history.
    segments.push({
      type: "tool-call",
      toolCallId: `pollinations-call-${counter.next++}`,
      toolName: fn.name,
      input: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments),
    })
  }
  return segments
}

// XML dialects observed 2026-11-28 from GPT-6-Luna (Pollinations community
// model routed to varying Poe backends): the pair form
// <tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
// from the user's real TUI paste, and the function-call form
// <tool_call>name(k="v", k2="v2")</tool_call> from a live agent-loop run,
// where backends also closed envelopes with a stray </arg_value>. Promotion
// is strict and matches the JSON dialects: the envelope must be
// structurally complete, the tool must have been offered, the argument keys
// must pass the same schema-shape gate, and an argument whose declared type
// is not a string must itself be valid JSON. String-typed (or untyped)
// arguments pass through as raw text, which is how the observed model
// writes them (e.g. a bare regex). Any failure demotes only that envelope
// to visible text — later envelopes still parse — and the tool layer's own
// schema validation still runs on every promoted call.
type XmlDecode = { status: "ok"; segment: Segment; end: number } | { status: "incomplete" } | { status: "malformed" }

function decodeXmlToolCall(
  content: string,
  start: number,
  tools: Map<string, unknown>,
  counter: Counter,
  final: boolean,
): XmlDecode {
  const first = start + TOOL_CALL_OPEN.length
  let nameEnd = first
  while (nameEnd < content.length && content[nameEnd] !== "<" && content[nameEnd] !== "(") nameEnd++
  if (nameEnd >= content.length) return { status: "incomplete" }
  const name = content.slice(first, nameEnd).trim()
  if (!name) return { status: "malformed" }
  const parsed =
    content[nameEnd] === "("
      ? decodeXmlCallArguments(content, nameEnd, name, tools, final)
      : decodeXmlPairArguments(content, nameEnd, name, tools)
  if (parsed.status !== "ok") return parsed
  if (!tools.has(name) || !inputQualifies(Object.keys(parsed.input), tools.get(name))) return { status: "malformed" }
  return {
    status: "ok",
    segment: {
      type: "tool-call",
      toolCallId: `pollinations-call-${counter.next++}`,
      toolName: name,
      input: JSON.stringify(parsed.input),
    },
    end: parsed.end,
  }
}

type XmlArguments =
  | { status: "ok"; input: Record<string, unknown>; end: number }
  | { status: "incomplete" }
  | { status: "malformed" }

// Streaming chunks can cut inside a tag. A remainder that is a strict
// prefix of an expected tag must wait for more data (incomplete), never
// demote as malformed.
function isTagPrefix(content: string, cursor: number, ...tags: string[]): boolean {
  const rest = content.slice(cursor)
  return tags.some((tag) => rest.length > 0 && rest.length < tag.length && tag.startsWith(rest))
}

// Pair form: <arg_key>k</arg_key><arg_value>v</arg_value> until the closer.
// Whitespace between elements is tolerated; whitespace inside values is
// preserved.
function decodeXmlPairArguments(
  content: string,
  start: number,
  name: string,
  tools: Map<string, unknown>,
): XmlArguments {
  const schema = tools.get(name)
  const input: Record<string, unknown> = {}
  let cursor = start
  while (true) {
    while (cursor < content.length && /\s/.test(content[cursor])) cursor++
    if (cursor >= content.length) return { status: "incomplete" }
    if (content.startsWith(TOOL_CALL_CLOSE, cursor)) {
      return { status: "ok", input, end: cursor + TOOL_CALL_CLOSE.length }
    }
    if (isTagPrefix(content, cursor, TOOL_CALL_CLOSE, ARG_KEY_OPEN)) return { status: "incomplete" }
    if (!content.startsWith(ARG_KEY_OPEN, cursor)) return { status: "malformed" }
    const keyEnd = content.indexOf(ARG_KEY_CLOSE, cursor + ARG_KEY_OPEN.length)
    if (keyEnd < 0) return { status: "incomplete" }
    const key = content.slice(cursor + ARG_KEY_OPEN.length, keyEnd)
    cursor = keyEnd + ARG_KEY_CLOSE.length
    while (cursor < content.length && /\s/.test(content[cursor])) cursor++
    if (cursor >= content.length) return { status: "incomplete" }
    if (isTagPrefix(content, cursor, ARG_VALUE_OPEN)) return { status: "incomplete" }
    if (!content.startsWith(ARG_VALUE_OPEN, cursor)) return { status: "malformed" }
    const valueEnd = content.indexOf(ARG_VALUE_CLOSE, cursor + ARG_VALUE_OPEN.length)
    if (valueEnd < 0) return { status: "incomplete" }
    const value = content.slice(cursor + ARG_VALUE_OPEN.length, valueEnd)
    cursor = valueEnd + ARG_VALUE_CLOSE.length
    if (!key || key in input) return { status: "malformed" }
    const decoded = xmlArgumentValue(schema, key, value)
    if (!decoded.ok) return { status: "malformed" }
    input[key] = decoded.value
  }
}

// Function-call form: name(k="v", k2="v2") with JSON string literals as
// values. The observed backend also closed this form with a stray
// </arg_value>; both closers are accepted at this position only.
function decodeXmlCallArguments(
  content: string,
  open: number,
  name: string,
  tools: Map<string, unknown>,
  final: boolean,
): XmlArguments {
  const schema = tools.get(name)
  const input: Record<string, unknown> = {}
  let cursor = open + 1
  const skipWhitespace = () => {
    while (cursor < content.length && /\s/.test(content[cursor])) cursor++
  }
  skipWhitespace()
  if (cursor >= content.length) return { status: "incomplete" }
  if (content[cursor] !== ")") {
    while (true) {
      const keyMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(content.slice(cursor))
      if (!keyMatch) return { status: cursor >= content.length ? "incomplete" : "malformed" }
      const key = keyMatch[0]
      cursor += key.length
      skipWhitespace()
      if (cursor >= content.length) return { status: "incomplete" }
      if (content[cursor] !== "=") return { status: "malformed" }
      cursor++
      skipWhitespace()
      if (cursor >= content.length) return { status: "incomplete" }
      if (content[cursor] !== '"') return { status: "malformed" }
      // A quote closes the value only when preceded by an even number of
      // backslashes: an odd run escapes the quote itself, an even run ends
      // in an escaped backslash and the quote is real. JSON.parse below
      // still validates every escape strictly.
      let valueEnd = cursor + 1
      while (valueEnd < content.length) {
        if (content[valueEnd] === '"') {
          let backslashes = 0
          for (let k = valueEnd - 1; k > cursor && content[k] === "\\"; k--) backslashes++
          if (backslashes % 2 === 0) break
        }
        valueEnd++
      }
      if (valueEnd >= content.length) return { status: "incomplete" }
      let raw: string
      try {
        raw = JSON.parse(content.slice(cursor, valueEnd + 1)) as string
      } catch {
        return { status: "malformed" }
      }
      cursor = valueEnd + 1
      if (key in input) return { status: "malformed" }
      const decoded = xmlArgumentValue(schema, key, raw)
      if (!decoded.ok) return { status: "malformed" }
      input[key] = decoded.value
      skipWhitespace()
      if (cursor >= content.length) return { status: "incomplete" }
      if (content[cursor] === ",") {
        cursor++
        skipWhitespace()
        continue
      }
      if (content[cursor] === ")") {
        cursor++
        break
      }
      return { status: "malformed" }
    }
  } else {
    cursor++
  }
  skipWhitespace()
  if (cursor >= content.length) return { status: "incomplete" }
  if (content.startsWith(TOOL_CALL_CLOSE, cursor)) {
    return { status: "ok", input, end: cursor + TOOL_CALL_CLOSE.length }
  }
  if (isTagPrefix(content, cursor, TOOL_CALL_CLOSE, ARG_VALUE_CLOSE)) return { status: "incomplete" }
  if (content.startsWith(ARG_VALUE_CLOSE, cursor)) {
    let end = cursor + ARG_VALUE_CLOSE.length
    // Observed backend (2026-11-28 live run): envelopes closed by the stray
    // </arg_value> were followed by a redundant </tool_call>. Consuming it
    // here is transport cleanup only — it never creates or alters a call —
    // and keeps the dangling tag from rendering as junk text.
    let lookahead = end
    while (lookahead < content.length && /\s/.test(content[lookahead])) lookahead++
    if (lookahead >= content.length) {
      // Alias-closed envelope at the tail: in flight, wait to see whether the
      // redundant closer follows; at content end, promote as-is.
      if (!final) return { status: "incomplete" }
      return { status: "ok", input, end }
    }
    if (isTagPrefix(content, lookahead, TOOL_CALL_CLOSE)) return { status: "incomplete" }
    if (content.startsWith(TOOL_CALL_CLOSE, lookahead)) end = lookahead + TOOL_CALL_CLOSE.length
    return { status: "ok", input, end }
  }
  return { status: "malformed" }
}

function xmlArgumentValue(schema: unknown, key: string, raw: string): { ok: true; value: unknown } | { ok: false } {
  const declared = isRecord(schema) && isRecord(schema.properties) ? schema.properties[key] : undefined
  const type = isRecord(declared) ? declared.type : undefined
  if (type === "string" || type === undefined) return { ok: true, value: raw }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false }
  }
}

function flatInputQualifies(record: Record<string, unknown>, schema: unknown): boolean {
  return inputQualifies(
    Object.keys(record).filter((key) => key !== "name"),
    schema,
  )
}

// Input-shape qualification shared by the flat and assistant-message
// dialects (a shape gate, not validation; the tool's own schema decode still
// runs on promoted calls). The schema is treated like the repo's tool layer
// treats it: object schemas with declared "properties" are closed to extra
// keys unless they opt out with additionalProperties: true or
// patternProperties, and every "required" key must be present. Schemas that
// cannot discriminate (no properties object, or $ref/anyOf/oneOf/allOf at
// the top level) accept, so demotion only happens on positive evidence of a
// mismatch and open/zero-argument tools keep working.
function inputQualifies(keys: string[], schema: unknown): boolean {
  if (!isRecord(schema)) return true
  if ("$ref" in schema || "anyOf" in schema || "oneOf" in schema || "allOf" in schema) return true
  if (!isRecord(schema.properties)) return true
  const properties = schema.properties as Record<string, unknown>
  const open = schema.additionalProperties === true || isRecord(schema.patternProperties)
  if (!open && keys.some((key) => !(key in properties))) return false
  const required = Array.isArray(schema.required) ? schema.required : []
  return required.every((key) => typeof key !== "string" || keys.includes(key))
}

function flatArgumentsInput(record: Record<string, unknown>): string {
  const { name: _, ...rest } = record
  return JSON.stringify(rest)
}

type JsonScan =
  | { status: "complete"; value: unknown; end: number }
  | { status: "incomplete" }
  | { status: "invalid"; end: number }

// Balanced-brace scan that reports incomplete input separately from malformed
// input, so streaming can wait for more chunks instead of misclassifying.
function scanJSONObject(text: string, start: number): JsonScan {
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const character = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (quoted) {
      if (character === "\\") escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') {
      quoted = true
      continue
    }
    if (character === "{") depth++
    else if (character === "}") {
      depth--
      if (depth === 0) {
        try {
          return { status: "complete", value: JSON.parse(text.slice(start, i + 1)), end: i + 1 }
        } catch {
          return { status: "invalid", end: i + 1 }
        }
      }
    }
  }
  return { status: "incomplete" }
}

function coalesce(segments: Segment[]) {
  return segments.reduce<Segment[]>((result, segment) => {
    const previous = result[result.length - 1]
    if (previous?.type === "text" && segment.type === "text") {
      return [...result.slice(0, -1), { type: "text", text: previous.text + segment.text }]
    }
    return [...result, segment]
  }, [])
}
