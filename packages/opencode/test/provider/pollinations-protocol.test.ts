/* oxlint-disable typescript-eslint/no-unsafe-type-assertion -- middleware callbacks require unused model operations */
import { describe, expect, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { parsePollinationsProtocol, pollinationsProtocolMiddleware } from "../../src/provider/pollinations-protocol"
import { Parameters as ReadToolParameters } from "../../src/tool/read"
import { Parameters as GrepToolParameters } from "../../src/tool/grep"
import { Parameters as GlobToolParameters } from "../../src/tool/glob"
import { Parameters as TodoToolParameters } from "../../src/tool/todo"
import { ToolJsonSchema } from "../../src/tool/json-schema"

const options: LanguageModelV3CallOptions = {
  prompt: [],
  tools: [{ type: "function", name: "finish", inputSchema: { type: "object" } }],
}
// The real schema the agent loop offers for the read tool, generated from
// the tool's own Effect Schema parameters by the repo's converter.
const readToolOptions: LanguageModelV3CallOptions = {
  prompt: [],
  tools: [
    {
      type: "function",
      name: "read",
      inputSchema: ToolJsonSchema.fromSchema(ReadToolParameters as never),
    },
  ],
}
// A tool whose schema explicitly allows extra keys.
const openToolOptions: LanguageModelV3CallOptions = {
  prompt: [],
  tools: [
    {
      type: "function",
      name: "read",
      inputSchema: {
        type: "object",
        properties: { filePath: { type: "string" } },
        required: ["filePath"],
        additionalProperties: true,
      },
    },
  ],
}
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}

describe("Pollinations text protocol", () => {
  test("maps the observed GLM assistant, reasoning, and finish envelopes", async () => {
    const fixture = await Bun.file("test/fixtures/pollinations/glm-5.3-flash-observed.json").json()
    expect(parsePollinationsProtocol(fixture.content, options)).toEqual([
      { type: "reasoning", text: "The user only said hello." },
      { type: "text", text: "Hello! How can I help you today?" },
      { type: "reasoning", text: "I should finish after answering." },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "finish",
        input: '{"message":"Greeted the user."}',
      },
    ])
  })

  test("preserves normal text and ordinary JSON", () => {
    expect(parsePollinationsProtocol("Hello.", options)).toEqual([{ type: "text", text: "Hello." }])
    const json = '{"name":"Ada","arguments":{"example":true},"note":"user-facing"}'
    expect(parsePollinationsProtocol(json, options)).toEqual([{ type: "text", text: json }])
    const quoted = "A model may literally write <think>example</think> in documentation."
    expect(parsePollinationsProtocol(quoted, options)).toEqual([{ type: "text", text: quoted }])
  })

  test("salvages truncated reasoning instead of aborting the turn", () => {
    // A model truncated mid-think-block used to throw and kill the whole turn.
    expect(parsePollinationsProtocol("<think>unfinished", options)).toEqual([{ type: "reasoning", text: "unfinished" }])
    // An unterminated think block inside ordinary prose stays ordinary text.
    const prose = "Sure! <think>still thinking"
    expect(parsePollinationsProtocol(prose, options)).toEqual([{ type: "text", text: prose }])
  })

  test("demotes calls to unavailable protocol tools instead of aborting the turn", () => {
    // A hallucinated tool name used to throw and kill the whole turn; the
    // envelope now stays visible as ordinary text.
    const envelope = '{"name":"shell","arguments":{"command":"pwd"}}'
    expect(parsePollinationsProtocol(envelope, options)).toEqual([{ type: "text", text: envelope }])
    const mixed = `<think>I will run a command.</think>${envelope}`
    expect(parsePollinationsProtocol(mixed, options)).toEqual([
      { type: "reasoning", text: "I will run a command." },
      { type: "text", text: envelope },
    ])
  })

  test("never promotes documentation that quotes think blocks and tool examples", () => {
    // Regression: a think block anywhere in prose used to enable promotion of
    // a following envelope into a real tool call.
    const content =
      'The syntax is <think>reasoning</think> then {"name":"finish","arguments":{"ok":true}} as an example.'
    expect(parsePollinationsProtocol(content, options)).toEqual([{ type: "text", text: content }])
    const fenced = 'You can call it like this:\n\n```json\n{"name":"finish","arguments":{"ok":true}}\n```'
    expect(parsePollinationsProtocol(fenced, options)).toEqual([{ type: "text", text: fenced }])
    const preamble = 'Here is the weather: <think>checking</think>{"name":"finish","arguments":{"ok":true}}'
    expect(parsePollinationsProtocol(preamble, options)).toEqual([{ type: "text", text: preamble }])
  })

  test("keeps prose that quotes envelope-shaped JSON for an offered tool as text", () => {
    const content = 'You can call it like this:\n\n```json\n{"name":"finish","arguments":{"ok":true}}\n```'
    expect(parsePollinationsProtocol(content, options)).toEqual([{ type: "text", text: content }])
  })

  test("parses escaped quotes and backslashes inside envelopes", () => {
    const content = String.raw`{"name":null,"message":"a\"b\\c"}`
    expect(parsePollinationsProtocol(content, options)).toEqual([{ type: "text", text: String.raw`a"b\c` }])
  })

  test("keeps malformed, ambiguous, and nested protocol-shaped JSON visible", () => {
    const malformed = '{"name":null,"message":'
    expect(parsePollinationsProtocol(malformed, options)).toEqual([{ type: "text", text: malformed }])
    const extra = '{"name":null,"message":"hello","extra":true}'
    expect(parsePollinationsProtocol(extra, options)).toEqual([{ type: "text", text: extra }])
    const nested = '{"example":{"name":"finish","arguments":{"message":"must remain data"}}}'
    expect(parsePollinationsProtocol(nested, options)).toEqual([{ type: "text", text: nested }])
  })

  test("maps non-streaming output to native AI SDK content", async () => {
    const result = await pollinationsProtocolMiddleware.wrapGenerate!({
      params: options,
      model: undefined as never,
      doStream: undefined as never,
      doGenerate: async () => ({
        content: [{ type: "text", text: '<think>private</think>{"name":"finish","arguments":{"ok":true}}' }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    })
    expect(result.content).toEqual([
      { type: "reasoning", text: "private" },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "finish",
        input: '{"ok":true}',
      },
    ])
    expect(result.finishReason.unified).toBe("tool-calls")
  })

  test("assembles fragmented streaming delimiters and arguments", async () => {
    const chunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "upstream" },
      { type: "text-delta", id: "upstream", delta: "<thi" },
      { type: "text-delta", id: "upstream", delta: "nk>private</th" },
      { type: "text-delta", id: "upstream", delta: 'ink>{"name":"finish","arg' },
      { type: "text-delta", id: "upstream", delta: 'uments":{"ok":true}}' },
      { type: "text-end", id: "upstream" },
      {
        type: "finish",
        usage,
        finishReason: { unified: "stop", raw: "stop" },
      },
    ] satisfies LanguageModelV3StreamPart[]
    const wrapped = await pollinationsProtocolMiddleware.wrapStream!({
      params: options,
      model: undefined as never,
      doGenerate: undefined as never,
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            chunks.forEach((chunk) => controller.enqueue(chunk))
            controller.close()
          },
        }),
      }),
    })
    const events: LanguageModelV3StreamPart[] = []
    const reader = wrapped.stream.getReader()
    while (true) {
      const item = await reader.read()
      if (item.done) break
      events.push(item.value)
    }
    expect(events.map((event) => event.type)).toEqual([
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-call",
      "finish",
    ])
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })

  test("streams plain text live instead of buffering until the end", async () => {
    const chunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "upstream" },
      { type: "text-delta", id: "upstream", delta: "Hello " },
      { type: "text-delta", id: "upstream", delta: "world" },
      { type: "text-end", id: "upstream" },
      { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
    ] satisfies LanguageModelV3StreamPart[]
    const events = await streamEvents(chunks)
    expect(events.map((event) => event.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "finish",
    ])
  })

  test("emits protocol reasoning as soon as the think block closes", async () => {
    // The stream stays open after these chunks; reasoning must already be out.
    const chunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "upstream" },
      { type: "text-delta", id: "upstream", delta: "<think>checking</think>" },
      { type: "text-delta", id: "upstream", delta: '{"name":"fin' },
    ] satisfies LanguageModelV3StreamPart[]
    const wrapped = await pollinationsProtocolMiddleware.wrapStream!({
      params: options,
      model: undefined as never,
      doGenerate: undefined as never,
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            chunks.forEach((chunk) => controller.enqueue(chunk))
            // Not closed: more protocol content would follow.
          },
        }),
      }),
    })
    const reader = wrapped.stream.getReader()
    const read = async () => {
      const item = await Promise.race([reader.read(), new Promise<undefined>((resolve) => setTimeout(resolve, 500))])
      return item && !(item as { done?: boolean }).done
        ? (item as { value: LanguageModelV3StreamPart }).value
        : undefined
    }
    const events: string[] = []
    for (let i = 0; i < 6; i++) {
      const event = await read()
      if (!event) break
      events.push(event.type)
    }
    expect(events).toEqual(["stream-start", "reasoning-start", "reasoning-delta", "reasoning-end"])
  })

  test("streams an unavailable-tool envelope as one clean text part", async () => {
    // Regression: the real text part must not wrap synthetic parts, and the
    // demoted envelope produces exactly one text-end.
    const chunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "upstream" },
      { type: "text-delta", id: "upstream", delta: '<think>trying</think>{"name":"shell","arg' },
      { type: "text-delta", id: "upstream", delta: 'uments":{"command":"pwd"}}' },
      { type: "text-end", id: "upstream" },
      { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
    ] satisfies LanguageModelV3StreamPart[]
    const events = await streamEvents(chunks)
    expect(events.map((event) => event.type)).toEqual([
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ])
  })

  test("decodes reasoning and text without a tool call in generate", async () => {
    // Regression: generate must return the decoded content even when no tool
    // was called; the raw protocol must not leak through.
    const result = await pollinationsProtocolMiddleware.wrapGenerate!({
      params: options,
      model: undefined as never,
      doStream: undefined as never,
      doGenerate: async () => ({
        content: [{ type: "text", text: '<think>checking</think>{"name":null,"message":"Sunny in Recife."}' }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    })
    expect(result.content).toEqual([
      { type: "reasoning", text: "checking" },
      { type: "text", text: "Sunny in Recife." },
    ])
    expect(result.finishReason.unified).toBe("stop")
  })

  test("keeps interior spacing across chunk boundaries in protocol mode", async () => {
    // Regression: whitespace held at a delta boundary was dropped when the
    // text run continued, concatenating words ("Helloworld").
    const chunks = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "upstream" },
      { type: "text-delta", id: "upstream", delta: "<think>r</think>Hello " },
      { type: "text-delta", id: "upstream", delta: "wor" },
      { type: "text-delta", id: "upstream", delta: 'ld {"name":"finish","arguments":{"ok":true}}' },
      { type: "text-end", id: "upstream" },
      { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
    ] satisfies LanguageModelV3StreamPart[]
    const wrapped = await pollinationsProtocolMiddleware.wrapStream!({
      params: options,
      model: undefined as never,
      doGenerate: undefined as never,
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            chunks.forEach((chunk) => controller.enqueue(chunk))
            controller.close()
          },
        }),
      }),
    })
    const events: LanguageModelV3StreamPart[] = []
    const reader = wrapped.stream.getReader()
    while (true) {
      const item = await reader.read()
      if (item.done) break
      events.push(item.value)
    }
    const text = events
      .filter((event) => event.type === "text-delta")
      .map((event) => (event as { delta: string }).delta)
      .join("")
    expect(text).toBe("Hello world")
    expect(events.map((event) => event.type)).toEqual([
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-delta",
      "text-delta",
      "text-end",
      "tool-call",
      "finish",
    ])
    // Parity with the batch parse of the same full content.
    const batch = parsePollinationsProtocol(
      '<think>r</think>Hello world {"name":"finish","arguments":{"ok":true}}',
      options,
    )
    expect(batch).toEqual([
      { type: "reasoning", text: "r" },
      { type: "text", text: "Hello world" },
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "finish", input: '{"ok":true}' },
    ])
  })

  test("decodes the flat envelope dialect observed in the real agent loop", () => {
    // Real capture shape (GLM driving the shell/finish tools): parameters as
    // top-level keys instead of nested under "arguments".
    const shellOptions: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [
        { type: "function", name: "shell", inputSchema: { type: "object" } },
        { type: "function", name: "finish", inputSchema: { type: "object" } },
      ],
    }
    const content =
      '<think>I will run it.</think>{"name":"shell","command":"echo hello-world"}\n{"name":"finish","reason":"success","result":"done"}'
    expect(parsePollinationsProtocol(content, shellOptions)).toEqual([
      { type: "reasoning", text: "I will run it." },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "shell",
        input: '{"command":"echo hello-world"}',
      },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-1",
        toolName: "finish",
        input: '{"reason":"success","result":"done"}',
      },
    ])
    // A flat envelope naming a tool that was not offered still demotes to text.
    const unknown = '{"name":"shell","command":"pwd"}'
    expect(parsePollinationsProtocol(unknown, options)).toEqual([{ type: "text", text: unknown }])
  })

  test("qualifies flat envelopes against the offered tool's input schema", () => {
    // Real converted tool shapes (effect Struct semantics: closed to extra
    // keys unless additionalProperties/patternProperties opt out).
    const shell = {
      type: "object",
      properties: { command: { type: "string" }, timeout: { type: "number" }, workdir: { type: "string" } },
      required: ["command"],
    }
    const read = {
      type: "object",
      properties: { filePath: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
      required: ["filePath"],
    }
    const finish = {
      type: "object",
      properties: { reason: { type: "string" }, result: { type: "string" } },
      required: ["reason", "result"],
    }
    const list = { type: "object", properties: {}, required: [] }
    const freeform = { type: "object" }
    const opts = (tools: unknown[]): LanguageModelV3CallOptions => ({
      prompt: [],
      tools: tools as LanguageModelV3CallOptions["tools"],
    })
    const types = (doc: string, tools: unknown[]) =>
      parsePollinationsProtocol(doc, opts(tools)).map((part) =>
        part.type === "tool-call" ? `call:${part.toolName}` : part.type,
      )

    const shellTool = { type: "function", name: "shell", inputSchema: shell }
    const readTool = { type: "function", name: "read", inputSchema: read }
    const finishTool = { type: "function", name: "finish", inputSchema: finish }

    // Ordinary leading JSON that names an offered tool but does not match its
    // parameters stays text (Kilo review case): wrong key for read, and
    // package.json-like / config-like data.
    expect(types('{"name":"read","path":"./env"}', [readTool])).toEqual(["text"])
    expect(types('{"name":"read","version":"1.0.0","description":"x"}', [readTool])).toEqual(["text"])
    expect(types('{"name":"shell","enabled":true,"timeout":30}', [shellTool])).toEqual(["text"])
    // Required key missing, and metadata keys mixed into a real-looking call.
    expect(types('{"name":"shell","timeout":30}', [shellTool])).toEqual(["text"])
    expect(types('{"name":"shell","id":"x","command":"pwd"}', [shellTool])).toEqual(["text"])
    expect(types('{"name":"read"}', [readTool])).toEqual(["text"])
    // Legitimate calls with the real shapes still promote.
    expect(types('{"name":"shell","command":"pwd"}', [shellTool])).toEqual(["call:shell"])
    expect(types('{"name":"shell","command":"pwd","workdir":"/tmp"}', [shellTool])).toEqual(["call:shell"])
    expect(types('{"name":"read","filePath":"/tmp/a.txt"}', [readTool])).toEqual(["call:read"])
    expect(types('{"name":"finish","reason":"success","result":"done"}', [finishTool])).toEqual(["call:finish"])
    // Zero-argument tools: a bare name promotes against a closed empty
    // schema, but an unexpected key demotes.
    expect(types('{"name":"list"}', [{ type: "function", name: "list", inputSchema: list }])).toEqual(["call:list"])
    expect(types('{"name":"list","verbose":true}', [{ type: "function", name: "list", inputSchema: list }])).toEqual([
      "text",
    ])
    // Schemas that cannot discriminate (no properties object) accept.
    expect(
      types('{"name":"freeform","anything":"goes"}', [{ type: "function", name: "freeform", inputSchema: freeform }]),
    ).toEqual(["call:freeform"])
    // The nested dialect is not gated by this rule (pre-existing behavior).
    expect(types('{"name":"read","arguments":{"path":"./env"}}', [readTool])).toEqual(["call:read"])
    // A demoted flat envelope keeps its raw text visible.
    const raw = '{"name":"read","path":"./env"}'
    expect(parsePollinationsProtocol(raw, opts([readTool]))).toEqual([{ type: "text", text: raw }])
  })

  test("assigns unique tool call ids across content parts", async () => {
    const result = await pollinationsProtocolMiddleware.wrapGenerate!({
      params: options,
      model: undefined as never,
      doStream: undefined as never,
      doGenerate: async () => ({
        content: [
          { type: "text", text: '{"name":"finish","arguments":{"ok":true}}' },
          { type: "text", text: '{"name":"finish","arguments":{"ok":false}}' },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    })
    const ids = result.content.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)
    expect(ids).toEqual(["pollinations-call-0", "pollinations-call-1"])
  })

  test("decodes the serialized assistant-message dialect observed from GPT-6-Luna", () => {
    // Observed 2026-11-27 in the real TUI: Luna emits a whole serialized
    // assistant message as raw JSON text; its call ids match this
    // middleware's generated-id prefix (path anonymized).
    const envelope =
      '{"tool_calls":[{"id":"pollinations-call-1","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/example\\"}"}}],"role":"assistant","content":"No matches for that pattern."}'
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([
      { type: "text", text: "No matches for that pattern." },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "read",
        input: '{"filePath":"/tmp/example"}',
      },
    ])
  })

  test("decodes the reasoning_content sibling of the assistant-message dialect", () => {
    const envelope =
      '{"tool_calls":[{"id":"pollinations-call-2","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/example\\"}"}}],"reasoning_content":"The previous read call ended the turn without a result, so I will retry."}'
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([
      { type: "reasoning", text: "The previous read call ended the turn without a result, so I will retry." },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "read",
        input: '{"filePath":"/tmp/example"}',
      },
    ])
  })

  test("assigns fresh ids to every call in an assistant-message envelope", () => {
    // Echoed ids collide with calls already in history; they are discarded.
    const envelope =
      '{"tool_calls":[{"id":"pollinations-call-1","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/a\\"}"}},{"id":"pollinations-call-1","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/b\\"}"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "read", input: '{"filePath":"/tmp/a"}' },
      { type: "tool-call", toolCallId: "pollinations-call-1", toolName: "read", input: '{"filePath":"/tmp/b"}' },
    ])
  })

  test("accepts assistant-message arguments already decoded as an object", () => {
    const envelope = '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":{"filePath":"/tmp/a"}}}]}'
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "read", input: '{"filePath":"/tmp/a"}' },
    ])
  })

  test("demotes assistant-message envelopes that fail strict qualification", () => {
    // A call naming a tool that was not offered never executes.
    const unknownTool =
      '{"tool_calls":[{"type":"function","function":{"name":"shell","arguments":"{\\"command\\":\\"pwd\\"}"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(unknownTool, readToolOptions)).toEqual([{ type: "text", text: unknownTool }])
    // An arguments string that is not decodable JSON stays visible text.
    const badArguments =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{not json"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(badArguments, readToolOptions)).toEqual([{ type: "text", text: badArguments }])
    // Decodable JSON that is not an object is data, not a call.
    const scalarArguments =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"\\"/tmp/example\\""}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(scalarArguments, readToolOptions)).toEqual([
      { type: "text", text: scalarArguments },
    ])
    // Arguments decodable but inconsistent with the offered tool's real
    // schema (unknown key against the closed read schema, or a missing
    // required key) are JSON data, not a call: they stay visible text.
    const unknownKey =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/a\\",\\"unexpected\\":1}"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(unknownKey, readToolOptions)).toEqual([{ type: "text", text: unknownKey }])
    const missingRequired =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"offset\\":1}"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(missingRequired, readToolOptions)).toEqual([
      { type: "text", text: missingRequired },
    ])
    // Sibling keys beyond the observed assistant-message shape stay text.
    const extraKey =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/a\\"}"}}],"role":"assistant","finish_reason":"tool_calls"}'
    expect(parsePollinationsProtocol(extraKey, readToolOptions)).toEqual([{ type: "text", text: extraKey }])
    // A non-assistant role is not the observed dialect.
    const toolRole =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/a\\"}"}}],"role":"tool"}'
    expect(parsePollinationsProtocol(toolRole, readToolOptions)).toEqual([{ type: "text", text: toolRole }])
    // Ordinary prose quoting the dialect is never promoted (anchored rule).
    const quoted = `Documentation may show ${extraKey} without calling anything.`
    expect(parsePollinationsProtocol(quoted, readToolOptions)).toEqual([{ type: "text", text: quoted }])
  })

  test("honors schemas that permit extra properties in the assistant-message dialect", () => {
    const extraKey =
      '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/a\\",\\"unexpected\\":1}"}}],"role":"assistant"}'
    expect(parsePollinationsProtocol(extraKey, openToolOptions)).toEqual([
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "read",
        input: '{"filePath":"/tmp/a","unexpected":1}',
      },
    ])
  })

  test("maps the assistant-message dialect to native content in generate", async () => {
    const result = await pollinationsProtocolMiddleware.wrapGenerate!({
      params: readToolOptions,
      model: undefined as never,
      doStream: undefined as never,
      doGenerate: async () => ({
        content: [
          {
            type: "text",
            text: '{"tool_calls":[{"id":"pollinations-call-1","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/example\\"}"}}],"role":"assistant","content":"No matches for that pattern."}',
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      }),
    })
    expect(result.content).toEqual([
      { type: "text", text: "No matches for that pattern." },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "read",
        input: '{"filePath":"/tmp/example"}',
      },
    ])
    expect(result.finishReason.unified).toBe("tool-calls")
  })

  test("streams the fragmented assistant-message dialect as reasoning and a tool call", async () => {
    const events = await streamEvents(
      [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "upstream" },
        { type: "text-delta", id: "upstream", delta: '{"tool_calls":[{"id":"pollinations-call-2","type":"func' },
        {
          type: "text-delta",
          id: "upstream",
          delta: 'tion","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/example\\"}"}}],',
        },
        { type: "text-delta", id: "upstream", delta: '"reasoning_content":"Retrying the listing."}' },
        { type: "text-end", id: "upstream" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ],
      readToolOptions,
    )
    expect(events.map((event) => event.type)).toEqual([
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-call",
      "finish",
    ])
    const call = events.find((event) => event.type === "tool-call")
    expect(call).toMatchObject({
      toolCallId: "pollinations-call-0",
      toolName: "read",
      input: '{"filePath":"/tmp/example"}',
    })
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })

  test("promotes the dialect through wrapLanguageModel, the composition provider.ts uses", async () => {
    const { MockLanguageModelV3 } = await import("ai/test")
    const { wrapLanguageModel } = await import("ai")
    const mock = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "upstream" })
            controller.enqueue({
              type: "text-delta",
              id: "upstream",
              delta:
                '{"tool_calls":[{"id":"pollinations-call-1","type":"function","function":{"name":"read","arguments":"{\\"filePath\\":\\"/tmp/example\\"}"}}],"role":"assistant","content":"No matches for that pattern."}',
            })
            controller.enqueue({ type: "text-end", id: "upstream" })
            controller.enqueue({
              type: "finish",
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 1, text: 1, reasoning: undefined },
              },
              finishReason: { unified: "stop", raw: "stop" },
            })
            controller.close()
          },
        }),
      }),
    })
    const model = wrapLanguageModel({ model: mock, middleware: pollinationsProtocolMiddleware })
    const result = await model.doStream(readToolOptions)
    const events: LanguageModelV3StreamPart[] = []
    const reader = result.stream.getReader()
    while (true) {
      const item = await reader.read()
      if (item.done) break
      events.push(item.value)
    }
    expect(events.map((event) => event.type)).toEqual(["text-start", "text-delta", "text-end", "tool-call", "finish"])
    expect(events[3]).toMatchObject({
      toolCallId: "pollinations-call-0",
      toolName: "read",
      input: '{"filePath":"/tmp/example"}',
    })
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })
})

async function streamEvents(chunks: LanguageModelV3StreamPart[], params: LanguageModelV3CallOptions = options) {
  const wrapped = await pollinationsProtocolMiddleware.wrapStream!({
    params,
    model: undefined as never,
    doGenerate: undefined as never,
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          chunks.forEach((chunk) => controller.enqueue(chunk))
          controller.close()
        },
      }),
    }),
  })
  const events: LanguageModelV3StreamPart[] = []
  const reader = wrapped.stream.getReader()
  while (true) {
    const item = await reader.read()
    if (item.done) break
    events.push(item.value)
  }
  return events
}

describe("GPT-6-Luna variants observed 2026-11-28 (real TUI)", () => {
  // Both shapes come from the same real session driving "GPT 6 Luna (FREE)"
  // through Pollinations (community/scriptsnsenses-sys/gpt-6-luna:free),
  // which routes to Poe backends.
  const agentToolOptions: LanguageModelV3CallOptions = {
    prompt: [],
    tools: [
      { type: "function", name: "grep", inputSchema: ToolJsonSchema.fromSchema(GrepToolParameters as never) },
      { type: "function", name: "glob", inputSchema: ToolJsonSchema.fromSchema(GlobToolParameters as never) },
      { type: "function", name: "todowrite", inputSchema: ToolJsonSchema.fromSchema(TodoToolParameters as never) },
    ],
  }

  test("decodes a serialized assistant message whose tool_calls is a single object", () => {
    // Observed screenshot: tool_calls arrived as one bare object, not an
    // array; the arguments string carries a JSON-escaped Windows path.
    const envelope = JSON.stringify({
      tool_calls: {
        id: "pollinations-call-0",
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ filePath: "C:\\Users\\Test\\popup.js" }) },
      },
      reasoning_content: "checking the popup script",
      role: "assistant",
      content: "",
    })
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([
      { type: "reasoning", text: "checking the popup script" },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "read",
        input: JSON.stringify({ filePath: "C:\\Users\\Test\\popup.js" }),
      },
    ])
  })

  test("demotes an object-form tool_calls envelope for a tool that was not offered", () => {
    const envelope = JSON.stringify({
      tool_calls: { type: "function", function: { name: "shell", arguments: "{}" } },
      role: "assistant",
    })
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([{ type: "text", text: envelope }])
  })

  test("demotes an object-form envelope whose arguments string is not JSON", () => {
    const envelope = JSON.stringify({
      tool_calls: { type: "function", function: { name: "read", arguments: "{not json" } },
      role: "assistant",
    })
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([{ type: "text", text: envelope }])
  })

  test("demotes an object-form envelope whose arguments fail the tool's schema gate", () => {
    const envelope = JSON.stringify({
      tool_calls: { type: "function", function: { name: "read", arguments: JSON.stringify({ wrongKey: 1 }) } },
      role: "assistant",
    })
    expect(parsePollinationsProtocol(envelope, readToolOptions)).toEqual([{ type: "text", text: envelope }])
  })

  test("promotes a leading XML tool_call with string arguments kept raw", () => {
    // Observed paste: <tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
    const xml =
      "<tool_call>grep<arg_key>pattern</arg_key><arg_value>full\\s-?mode</arg_value><arg_key>include</arg_key><arg_value>*.js</arg_value></tool_call>"
    expect(parsePollinationsProtocol(xml, agentToolOptions)).toEqual([
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "grep",
        input: JSON.stringify({ pattern: "full\\s-?mode", include: "*.js" }),
      },
    ])
  })

  test("promotes concatenated XML tool_call envelopes in order", () => {
    const xml =
      "<tool_call>grep<arg_key>pattern</arg_key><arg_value>full mode</arg_value></tool_call>" +
      "<tool_call>glob<arg_key>pattern</arg_key><arg_value>*/</arg_value></tool_call>"
    expect(parsePollinationsProtocol(xml, agentToolOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "grep", input: '{"pattern":"full mode"}' },
      { type: "tool-call", toolCallId: "pollinations-call-1", toolName: "glob", input: '{"pattern":"*/"}' },
    ])
  })

  test("demotes an XML tool_call whose typed argument is malformed JSON", () => {
    // Observed paste: the todowrite payload was not valid JSON (missing
    // separators). It must never execute; it stays visible as text.
    const xml =
      '<tool_call>todowrite<arg_key>todos</arg_key><arg_value>{"content": "Locate references", "status": "in_progress", "priority": "high"}{"content": "Remove code", "status": "pending" "priority": "high"}</arg_value></tool_call>'
    expect(parsePollinationsProtocol(xml, agentToolOptions)).toEqual([{ type: "text", text: xml }])
  })

  test("demotes an XML tool_call naming a tool that was not offered", () => {
    const xml = "<tool_call>shell<arg_key>command</arg_key><arg_value>pwd</arg_value></tool_call>"
    expect(parsePollinationsProtocol(xml, agentToolOptions)).toEqual([{ type: "text", text: xml }])
  })

  test("demotes a structurally truncated XML tool_call envelope", () => {
    const xml = "<tool_call>grep<arg_key>pattern</arg_key><arg_value>abc"
    expect(parsePollinationsProtocol(xml, agentToolOptions)).toEqual([{ type: "text", text: xml }])
  })

  test("keeps prose that leads an XML tool_call as ordinary text", () => {
    // The anchor is deliberate: envelopes that do not lead the content (or
    // follow a think block) are quoted text, never executed.
    const prose =
      "Scope: remove the feature.\n<tool_call>grep<arg_key>pattern</arg_key><arg_value>x</arg_value></tool_call>"
    expect(parsePollinationsProtocol(prose, agentToolOptions)).toEqual([{ type: "text", text: prose }])
  })

  test("promotes an XML tool_call that follows a think block", () => {
    const mixed =
      "<think>searching first</think>\n<tool_call>grep<arg_key>pattern</arg_key><arg_value>full mode</arg_value></tool_call>"
    expect(parsePollinationsProtocol(mixed, agentToolOptions)).toEqual([
      { type: "reasoning", text: "searching first" },
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "grep", input: '{"pattern":"full mode"}' },
    ])
  })

  test("promotes a zero-argument XML tool_call when the tool requires nothing", () => {
    const zeroToolOptions: LanguageModelV3CallOptions = {
      prompt: [],
      tools: [{ type: "function", name: "pwd", inputSchema: { type: "object", properties: {} } }],
    }
    expect(parsePollinationsProtocol("<tool_call>pwd</tool_call>", zeroToolOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "pwd", input: "{}" },
    ])
  })

  test("streams an XML tool_call split across deltas like the batch parse", async () => {
    const events = await streamEvents(
      [
        { type: "text-start", id: "upstream" },
        { type: "text-delta", id: "upstream", delta: "<tool_call>grep<arg_key>pat" },
        { type: "text-delta", id: "upstream", delta: "tern</arg_key><arg_value>full mode</arg" },
        { type: "text-delta", id: "upstream", delta: "_value></tool_call>" },
        { type: "text-end", id: "upstream" },
        {
          type: "finish",
          usage,
          finishReason: { unified: "stop", raw: "stop" },
        },
      ],
      agentToolOptions,
    )
    expect(events.map((event) => event.type)).toEqual(["tool-call", "finish"])
    expect(events[0]).toMatchObject({
      toolCallId: "pollinations-call-0",
      toolName: "grep",
      input: '{"pattern":"full mode"}',
    })
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })

  test("streams an object-form tool_calls envelope like the batch parse", async () => {
    const envelope = JSON.stringify({
      tool_calls: {
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ filePath: "/tmp/example" }) },
      },
      role: "assistant",
      content: "",
    })
    const events = await streamEvents(
      [
        { type: "text-start", id: "upstream" },
        { type: "text-delta", id: "upstream", delta: envelope },
        { type: "text-end", id: "upstream" },
        {
          type: "finish",
          usage,
          finishReason: { unified: "stop", raw: "stop" },
        },
      ],
      readToolOptions,
    )
    expect(events.map((event) => event.type)).toEqual(["tool-call", "finish"])
    expect(events[0]).toMatchObject({
      toolCallId: "pollinations-call-0",
      toolName: "read",
      input: '{"filePath":"/tmp/example"}',
    })
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })
})

describe("mixed prose + XML shape observed 2026-11-28 (residual, by design)", () => {
  // Marco's paste shows model text ("Scope: …") in the same visible block as
  // the XML envelopes. When that mix arrives as ONE text part, the anchor
  // keeps everything ordinary text: nothing executes and the turn ends
  // without tool calls. This is deliberate — mid-prose promotion could
  // execute quoted examples — and it is the known residual gap.
  const agentToolOptions: LanguageModelV3CallOptions = {
    prompt: [],
    tools: [
      { type: "function", name: "grep", inputSchema: ToolJsonSchema.fromSchema(GrepToolParameters as never) },
      { type: "function", name: "todowrite", inputSchema: ToolJsonSchema.fromSchema(TodoToolParameters as never) },
    ],
  }

  test("prose plus a malformed XML envelope in one part: nothing executes", () => {
    const mixed =
      "Scope: remove the feature and verify nothing is left behind.\n" +
      '<tool_call>todowrite<arg_key>todos</arg_key><arg_value>{"content": "Locate references", "status": "pending" "priority": "high"}</arg_value></tool_call>' +
      "<tool_call>grep<arg_key>pattern</arg_key><arg_value>full mode</arg_value></tool_call>"
    expect(parsePollinationsProtocol(mixed, agentToolOptions)).toEqual([{ type: "text", text: mixed }])
  })

  test("streams the mixed shape as plain text with an unchanged finish reason", async () => {
    const mixed =
      "Scope: remove the feature.\n<tool_call>grep<arg_key>pattern</arg_key><arg_value>full mode</arg_value></tool_call>"
    const events = await streamEvents(
      [
        { type: "text-start", id: "upstream" },
        { type: "text-delta", id: "upstream", delta: mixed.slice(0, 20) },
        { type: "text-delta", id: "upstream", delta: mixed.slice(20) },
        { type: "text-end", id: "upstream" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ],
      agentToolOptions,
    )
    expect(events.map((event) => event.type)).toEqual(["text-start", "text-delta", "text-delta", "text-end", "finish"])
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "stop" } })
  })
})

describe("XML function-call form observed 2026-11-28 (live agent-loop run)", () => {
  // Reproduced live: a backend emitted <tool_call>name(k="v")</tool_call>,
  // also closing envelopes with a stray </arg_value>. The runtime nudged 3
  // times, the model never recovered a supported shape, and the turn died
  // on the finish-tool guard. These tests pin the decoded behavior.
  const readGrepOptions: LanguageModelV3CallOptions = {
    prompt: [],
    tools: [
      { type: "function", name: "read", inputSchema: ToolJsonSchema.fromSchema(ReadToolParameters as never) },
      { type: "function", name: "grep", inputSchema: ToolJsonSchema.fromSchema(GrepToolParameters as never) },
      { type: "function", name: "todowrite", inputSchema: ToolJsonSchema.fromSchema(TodoToolParameters as never) },
    ],
  }

  test("promotes the function-call form with a proper closer", () => {
    const xml = '<tool_call>grep(pattern="full mode", path="/tmp/x")</tool_call>'
    expect(parsePollinationsProtocol(xml, readGrepOptions)).toEqual([
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "grep",
        input: JSON.stringify({ pattern: "full mode", path: "/tmp/x" }),
      },
    ])
  })

  test("decodes the observed concatenated block with stray arg_value closers", () => {
    const block =
      '<tool_call>read(filePath="/tmp/e2e-luna")</arg_value>' +
      '<tool_call>grep(pattern="Full Mode", path="/tmp/e2e-luna")</arg_value>' +
      '<tool_call>grep(pattern="(?i)full[ _-]?mode", path="/tmp/e2e-luna")</arg_value></tool_call>'
    expect(parsePollinationsProtocol(block, readGrepOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "read", input: '{"filePath":"/tmp/e2e-luna"}' },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-1",
        toolName: "grep",
        input: '{"pattern":"Full Mode","path":"/tmp/e2e-luna"}',
      },
      {
        type: "tool-call",
        toolCallId: "pollinations-call-2",
        toolName: "grep",
        input: '{"pattern":"(?i)full[ _-]?mode","path":"/tmp/e2e-luna"}',
      },
    ])
  })

  test("consumes the redundant closer after a stray-closed envelope only", () => {
    // A standalone closer with no envelope is real text and stays visible.
    const stray = "done.</tool_call>"
    expect(parsePollinationsProtocol(stray, readGrepOptions)).toEqual([{ type: "text", text: stray }])
    // A demoted envelope keeps its raw text, closers included.
    const demoted = '<tool_call>shell(command="pwd")</arg_value></tool_call>'
    expect(parsePollinationsProtocol(demoted, readGrepOptions)).toEqual([{ type: "text", text: demoted }])
  })

  test("unescapes JSON string values", () => {
    const xml = '<tool_call>grep(pattern="a\\"b\\\\c")</tool_call>'
    expect(parsePollinationsProtocol(xml, readGrepOptions)).toEqual([
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "grep",
        input: JSON.stringify({ pattern: 'a"b\\c' }),
      },
    ])
  })

  test("parses a non-string-typed argument as JSON", () => {
    const xml =
      '<tool_call>todowrite(todos="[{\\"content\\":\\"a\\",\\"status\\":\\"pending\\",\\"priority\\":\\"high\\"}]")</tool_call>'
    expect(parsePollinationsProtocol(xml, readGrepOptions)).toEqual([
      {
        type: "tool-call",
        toolCallId: "pollinations-call-0",
        toolName: "todowrite",
        input: JSON.stringify({ todos: [{ content: "a", status: "pending", priority: "high" }] }),
      },
    ])
  })

  test("demotes an unterminated call without hiding a later envelope", () => {
    const mixed = '<tool_call>grep(pattern="x"</tool_call>' + '<tool_call>grep(pattern="y")</tool_call>'
    expect(parsePollinationsProtocol(mixed, readGrepOptions)).toEqual([
      { type: "text", text: '<tool_call>grep(pattern="x"</tool_call>' },
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "grep", input: '{"pattern":"y"}' },
    ])
  })

  test("demotes unquoted values and unknown tools", () => {
    const unquoted = "<tool_call>grep(pattern=x)</tool_call>"
    expect(parsePollinationsProtocol(unquoted, readGrepOptions)).toEqual([{ type: "text", text: unquoted }])
    const unknown = '<tool_call>shell(command="pwd")</tool_call>'
    expect(parsePollinationsProtocol(unknown, readGrepOptions)).toEqual([{ type: "text", text: unknown }])
  })

  test("streams the function-call form split across deltas", async () => {
    const events = await streamEvents(
      [
        { type: "text-start", id: "upstream" },
        { type: "text-delta", id: "upstream", delta: '<tool_call>grep(pattern="full' },
        { type: "text-delta", id: "upstream", delta: ' mode")</tool_call>' },
        { type: "text-end", id: "upstream" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ],
      readGrepOptions,
    )
    expect(events.map((event) => event.type)).toEqual(["tool-call", "finish"])
    expect(events[0]).toMatchObject({ toolName: "grep", input: '{"pattern":"full mode"}' })
    expect(events.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })

  test("quote scanner handles escaped backslashes and escaped quotes", () => {
    // A quote preceded by an even run of backslashes closes the value; an odd
    // run escapes the quote itself.
    expect(parsePollinationsProtocol('<tool_call>read(filePath="C:\\\\")</tool_call>', readGrepOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "read", input: '{"filePath":"C:\\\\\"}' },
    ])
    expect(parsePollinationsProtocol('<tool_call>read(filePath="a\\"b")</tool_call>', readGrepOptions)).toEqual([
      { type: "tool-call", toolCallId: "pollinations-call-0", toolName: "read", input: '{"filePath":"a\\"b"}' },
    ])
  })

  test("invalid JSON escapes still demote instead of being repaired", () => {
    expect(parsePollinationsProtocol('<tool_call>read(filePath="C:\\Users")</tool_call>', readGrepOptions)).toEqual([
      { type: "text", text: '<tool_call>read(filePath="C:\\Users")</tool_call>' },
    ])
  })
})

describe("exhaustive chunk-cut parity (batch vs stream)", () => {
  const sweepOptions: LanguageModelV3CallOptions = {
    prompt: [],
    tools: [
      { type: "function", name: "grep", inputSchema: ToolJsonSchema.fromSchema(GrepToolParameters as never) },
      { type: "function", name: "glob", inputSchema: ToolJsonSchema.fromSchema(GlobToolParameters as never) },
    ],
  }

  type Reduced =
    | { type: "text" | "reasoning"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: string }

  function reduceStream(events: LanguageModelV3StreamPart[]): Reduced[] {
    const parts = new Map<string, { type: "text" | "reasoning"; text: string }>()
    const order: Reduced[] = []
    for (const event of events) {
      if (event.type === "tool-call") {
        const call = event as unknown as { toolCallId: string; toolName: string; input: string }
        order.push({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: call.input })
        continue
      }
      const match = /^(text|reasoning)-(start|delta|end)$/.exec(event.type)
      if (!match) continue
      const id = (event as unknown as { id: string }).id
      if (match[2] === "start") {
        const part = { type: match[1] as "text" | "reasoning", text: "" }
        parts.set(id, part)
        order.push(part)
        continue
      }
      if (match[2] === "delta") parts.get(id)!.text += (event as unknown as { delta: string }).delta
    }
    return order
  }

  async function streamWithCuts(content: string, cuts: number[]) {
    const deltas: LanguageModelV3StreamPart[] = [{ type: "text-start", id: "upstream" }]
    let previous = 0
    for (const cut of cuts) {
      deltas.push({ type: "text-delta", id: "upstream", delta: content.slice(previous, cut) })
      previous = cut
    }
    deltas.push({ type: "text-delta", id: "upstream", delta: content.slice(previous) })
    deltas.push({ type: "text-end", id: "upstream" })
    deltas.push({ type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } })
    return streamEvents(deltas, sweepOptions)
  }

  const fixtures: Array<[string, string]> = [
    [
      "pair form",
      "<tool_call>grep<arg_key>pattern</arg_key><arg_value>full mode</arg_value><arg_key>include</arg_key><arg_value>*.js</arg_value></tool_call>",
    ],
    [
      "pair form with whitespace between elements",
      "<tool_call>grep<arg_key>pattern</arg_key>\n  <arg_value>full mode</arg_value>\n</tool_call>",
    ],
    ["function form", '<tool_call>grep(pattern="full mode", path="/tmp/x")</tool_call>'],
    [
      "multiple envelopes, mixed grammars",
      '<tool_call>grep<arg_key>pattern</arg_key><arg_value>a</arg_value></tool_call><tool_call>glob(pattern="*")</tool_call>',
    ],
    [
      "malformed envelope then a good one",
      '<tool_call>shell(command="pwd")</tool_call><tool_call>grep(pattern="y")</tool_call>',
    ],
    ["stray closer with redundant tool_call close", '<tool_call>grep(pattern="y")</arg_value></tool_call>'],
    [
      "function form with escaped backslash and escaped quote",
      '<tool_call>grep(pattern="C:\\\\\\"x", path="/tmp/x")</tool_call>',
    ],
  ]

  for (const [name, content] of fixtures) {
    test(`${name}: every two-chunk cut matches the batch parse`, async () => {
      const expected = parsePollinationsProtocol(content, sweepOptions)
      const expectFinish = expected.some((segment) => segment.type === "tool-call") ? "tool-calls" : "stop"
      for (let cut = 1; cut < content.length; cut++) {
        const events = await streamWithCuts(content, [cut])
        expect(reduceStream(events), `cut at ${cut}`).toEqual(expected)
        expect(events.at(-1), `cut at ${cut}`).toMatchObject({ finishReason: { unified: expectFinish } })
      }
    })

    test(`${name}: byte-by-byte matches the batch parse`, async () => {
      const expected = parsePollinationsProtocol(content, sweepOptions)
      const events = await streamWithCuts(
        content,
        Array.from({ length: content.length - 1 }, (_, i) => i + 1),
      )
      expect(reduceStream(events)).toEqual(expected)
    })
  }
})
