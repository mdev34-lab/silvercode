import { describe, expect, test } from "bun:test"
import { LLM, Message, Model, type Message as MessageType } from "@opencode-ai/llm"
import * as Gemini from "@opencode-ai/llm/protocols/gemini"
import * as GoogleInteractions from "@opencode-ai/llm/protocols/google-interactions"
import * as OpenAICompatibleChat from "@opencode-ai/llm/protocols/openai-compatible-chat"
import * as OpenAIResponses from "@opencode-ai/llm/protocols/openai-responses"
import { SessionMedia } from "@opencode-ai/core/session/media"
import type { AnyRoute } from "@opencode-ai/llm/route"
import type { Config } from "@opencode-ai/core/config"

/** Any protocol route with a provider and endpoint, erased to the shared route type. */
const route = (protocolRoute: AnyRoute): AnyRoute =>
  protocolRoute.with({ provider: "test-provider", endpoint: { baseURL: "https://test.invalid/" } })

/**
 * A model as the catalog declares it: input modalities are a list, and the
 * route carries the protocol that decides the media adapter.
 */
const model = (selected: AnyRoute, input: ReadonlyArray<string> = ["text", "audio", "video"]): Model =>
  Model.make({ id: "test-model", provider: "test-provider", route: route(selected), capabilities: { input } })

// A small, valid base64 payload (16 bytes). Large enough to be a real string,
// small enough that the budget tests can reason about it.
const b64 = (bytes: number) => "A".repeat(Math.ceil(bytes / 3) * 4)
const audio = (name = "clip.wav", mime = "audio/wav", bytes = 64) => ({
  type: "media" as const,
  mediaType: mime,
  data: b64(bytes),
  filename: name,
})
const video = (name = "clip.mp4", mime = "video/mp4", bytes = 64) => ({
  type: "media" as const,
  mediaType: mime,
  data: b64(bytes),
  filename: name,
})
const request = (messages: Parameters<typeof LLM.request>[0]["messages"]) =>
  LLM.request({ model: route(Gemini.route).model({ id: "test-model" }), messages })

type Content = Parameters<typeof Message.user>[0]

/** One user turn carrying these content parts. */
const user = (...parts: Content[]): MessageType =>
  Message.user((parts.length === 1 && typeof parts[0] === "string" ? parts[0] : parts) as Content) as MessageType


const mediaParts = (value: ReturnType<typeof request>) =>
  value.messages.flatMap((message) =>
    message.content.flatMap((part) => (part.type === "media" ? [part.mediaType] : [])),
  )
const texts = (value: ReturnType<typeof request>) =>
  value.messages.flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))

describe("SessionMedia.selection", () => {
  test("resolves the adapter from the route protocol", () => {
    expect(SessionMedia.selection(route(Gemini.route).model({ id: "m" })).adapter?.id).toBe("gemini-generate-content")
    expect(SessionMedia.selection(route(GoogleInteractions.route).model({ id: "m" })).adapter?.id).toBe(
      "google-interactions",
    )
    expect(SessionMedia.selection(route(OpenAICompatibleChat.route).model({ id: "m" })).adapter?.id).toBe("openai-chat")
    expect(SessionMedia.selection(route(OpenAIResponses.route).model({ id: "m" })).adapter?.id).toBe("openai-responses")
  })

  test("effective audio support needs the model claim and the adapter", () => {
    const gemini = SessionMedia.selection(model(Gemini.route, ["text", "audio"]))
    expect(gemini.capabilities.input?.audio).toBe(true)
    expect(SessionMedia.selection(model(OpenAIResponses.route, ["text", "audio"])).capabilities.input?.audio).toBe(
      true,
    )
    expect(SessionMedia.selection(model(OpenAIResponses.route, ["text", "audio"])).adapter?.input.audio).toEqual([])
  })
})

describe("SessionMedia.bound", () => {
  test("keeps audio and video the model and route both support", () => {
    const result = SessionMedia.bound(request([user(audio(), video())]), SessionMedia.selection(model(Gemini.route)))

    expect(result.removed).toBe(0)
    expect(mediaParts(result.request)).toEqual(["audio/wav", "video/mp4"])
  })

  test("replaces audio when the model does not advertise it", () => {
    const result = SessionMedia.bound(
      request([user(audio())]),
      SessionMedia.selection(model(Gemini.route, ["text", "image"])),
    )

    expect(result.removed).toBe(1)
    expect(result.reasons["unsupported-kind"]).toBe(1)
    expect(mediaParts(result.request)).toEqual([])
    expect(texts(result.request)[0]).toContain("does not accept audio input")
    expect(texts(result.request)[0]).toContain("clip.wav")
  })

  test("replaces video when only audio is supported", () => {
    const result = SessionMedia.bound(
      request([user(video())]),
      SessionMedia.selection(model(Gemini.route, ["text", "audio"])),
    )

    expect(result.removed).toBe(1)
    expect(texts(result.request)[0]).toContain("does not accept video input")
  })

  test("video support alone never qualifies audio", () => {
    const result = SessionMedia.bound(
      request([user(audio())]),
      SessionMedia.selection(model(Gemini.route, ["text", "video"])),
    )

    expect(result.removed).toBe(1)
    expect(result.reasons["unsupported-kind"]).toBe(1)
  })

  test("replaces a format the adapter does not implement", () => {
    const result = SessionMedia.bound(
      request([user(audio("voice.amr", "audio/amr"))]),
      SessionMedia.selection(model(Gemini.route)),
    )

    expect(result.removed).toBe(1)
    expect(result.reasons["unsupported-format"]).toBe(1)
    expect(texts(result.request)[0]).toContain("does not accept the audio/amr format")
  })

  test("a route with no audio lowering replaces audio instead of forwarding it", () => {
    const result = SessionMedia.bound(
      request([user(audio())]),
      SessionMedia.selection(model(OpenAIResponses.route, ["text", "audio"])),
    )

    expect(result.removed).toBe(1)
    expect(mediaParts(result.request)).toEqual([])
  })

  test("OpenAI Chat carries wav but not FLAC", () => {
    const wav = SessionMedia.bound(
      LLM.request({
        model: route(OpenAICompatibleChat.route).model({ id: "m" }),
        messages: [user(audio("a.wav", "audio/wav"))],
      }),
      SessionMedia.selection(model(OpenAICompatibleChat.route, ["text", "audio"])),
    )
    expect(wav.removed).toBe(0)

    const flac = SessionMedia.bound(
      LLM.request({
        model: route(OpenAICompatibleChat.route).model({ id: "m" }),
        messages: [user(audio("a.flac", "audio/flac"))],
      }),
      SessionMedia.selection(model(OpenAICompatibleChat.route, ["text", "audio"])),
    )
    expect(flac.removed).toBe(1)
    expect(flac.reasons["unsupported-format"]).toBe(1)
  })

  test("requests without media are returned unchanged by identity", () => {
    const input = request([user("hello"), Message.assistant("hi")])
    const result = SessionMedia.bound(input, SessionMedia.selection(model(Gemini.route)))

    expect(result.removed).toBe(0)
    expect(result.request).toBe(input)
  })

  test("removal markers are stable across identical calls", () => {
    const input = request([user(audio())])
    const selected = SessionMedia.selection(model(OpenAIResponses.route, ["text"]))
    const first = SessionMedia.bound(input, selected)
    const second = SessionMedia.bound(input, selected)

    expect(JSON.stringify(first.request)).toBe(JSON.stringify(second.request))
  })

  test("tool-result media is gated in place and stays replayable", () => {
    const input = LLM.request({
      model: route(Gemini.route).model({ id: "m" }),
      messages: [
        Message.assistant([{ type: "tool-call", id: "c1", name: "read", input: {} }]),
        Message.tool({
          id: "c1",
          name: "read",
          result: {
            type: "content",
            value: [
              { type: "text", text: "read ok" },
              { type: "file", uri: `data:audio/wav;base64,${b64(64)}`, mime: "audio/wav", name: "clip.wav" },
            ],
          },
        }),
      ],
    })
    const result = SessionMedia.bound(input, SessionMedia.selection(model(Gemini.route, ["text"])))

    expect(result.removed).toBe(1)
    const tool = result.request.messages[1]!.content[0]!
    expect(tool.type).toBe("tool-result")
    if (tool.type !== "tool-result" || tool.result.type !== "content") throw new Error("shape")
    expect(tool.result.value.map((item) => item.type)).toEqual(["text", "text"])
  })

  test("one byte budget applies across top-level and tool-result media in request order", () => {
    const input = request([
      user(audio("older.wav")),
      Message.assistant([{ type: "tool-call", id: "c1", name: "read", input: {} }]),
      Message.tool({
        id: "c1",
        name: "read",
        result: {
          type: "content",
          value: [
            { type: "text", text: "read ok" },
            { type: "file", uri: `data:audio/wav;base64,${b64(64)}`, mime: "audio/wav", name: "nested.wav" },
            { type: "file", uri: `data:image/png;base64,${b64(64)}`, mime: "image/png", name: "keep.png" },
            { type: "file", uri: `data:video/mp4;base64,${b64(64)}`, mime: "video/mp4", name: "new.mp4" },
          ],
        },
      }),
    ])
    const selected = SessionMedia.selection(model(Gemini.route))
    const limits = { ...SessionMedia.DEFAULT_BUDGET, triggerBytes: 2 * b64(64).length, targetBytes: b64(64).length }
    const result = SessionMedia.bound(input, selected, limits)

    expect(result.reasons.budget).toBe(2)
    expect(texts(result.request)[0]).toContain("older.wav")
    expect(result.request.messages[1]).toEqual(input.messages[1])
    expect(result.request.messages[2]!.content[0]).toMatchObject({
      type: "tool-result",
      id: "c1",
      name: "read",
      result: {
        type: "content",
        value: [
          { type: "text", text: "read ok" },
          { type: "text", text: expect.stringContaining("nested.wav") },
          { type: "file", name: "keep.png" },
          { type: "file", name: "new.mp4" },
        ],
      },
    })
    const within = SessionMedia.bound(input, selected, { ...limits, triggerBytes: 3 * b64(64).length })
    expect(within.request).toBe(input)
  })

  test("rolls the item budget from the oldest audio or video item", () => {
    // The trigger is inclusive: three items need a trigger of two to start a cut.
    const limits = { ...SessionMedia.DEFAULT_BUDGET, triggerItems: 2, targetItems: 1, triggerBytes: Infinity }
    const result = SessionMedia.bound(
      request([user(audio("one.wav")), user(audio("two.wav")), user(video("three.mp4"))]),
      SessionMedia.selection(model(Gemini.route)),
      limits,
    )

    expect(result.removed).toBe(2)
    expect(mediaParts(result.request)).toEqual(["video/mp4"])
    /**
     * Markers name what was dropped and why, so a model reading the transcript
     * knows the attachment existed and cannot be described from memory.
     */
    expect(texts(result.request).filter((text) => text.includes("removed to reduce the request size"))).toHaveLength(2)
  })

  test("the budget cut is cache-stable between requests", () => {
    const limits = { ...SessionMedia.DEFAULT_BUDGET, triggerItems: 2, targetItems: 1, triggerBytes: Infinity }
    const selected = SessionMedia.selection(model(Gemini.route))
    const three = request([user(audio("one.wav")), user(audio("two.wav")), user(audio("three.wav"))])
    const four = request([
      user(audio("one.wav")),
      user(audio("two.wav")),
      user(audio("three.wav")),
      user(audio("four.wav")),
    ])

    // Both requests drop the same two oldest items, so the replaced prefix does
    // not change just because one more turn arrived.
    const before = SessionMedia.bound(three, selected, limits).request
    const after = SessionMedia.bound(four, selected, limits).request
    const prefix = (value: typeof before) => JSON.stringify(value.messages.slice(0, 3))
    expect(prefix(after)).toBe(prefix(before))
    // The fourth item still fits the trigger, so the cut stays where it was and
    // the two newest items are both sent.
    expect(mediaParts(after)).toEqual(["audio/wav", "audio/wav"])
  })

  test("rolls the byte budget independently of the item count", () => {
    const limits = { triggerBytes: 200, targetBytes: 100, triggerItems: Infinity, targetItems: Infinity }
    const result = SessionMedia.bound(
      request([user(audio("one.wav", "audio/wav", 96)), user(audio("two.wav", "audio/wav", 96))]),
      SessionMedia.selection(model(Gemini.route)),
      limits,
    )

    // 96 bytes is 128 base64 characters, so the second clip passes the 200
    // character trigger. The newest item always survives, so the cut stops at
    // one item even though that item is still above the 100 character target.
    expect(result.removed).toBe(1)
    expect(result.reasons.budget).toBe(1)
    expect(mediaParts(result.request)).toEqual(["audio/wav"])
  })

  test("configured budgets fold over documents with last-wins scalars", () => {
    const document = (media: { trigger_items?: number; target_items?: number }) =>
      ({
        type: "document" as const,
        path: "test.json",
        info: { attachments: { media } },
      }) as unknown as Config.Entry

    expect(
      SessionMedia.budget([document({ trigger_items: 6 }), document({ target_items: 3 })]),
    ).toEqual({ ...SessionMedia.DEFAULT_BUDGET, triggerItems: 6, targetItems: 3 })
  })
})

describe("SessionMedia.estimate", () => {
  test("prices images, pdfs, audio and video by kind", () => {
    expect(SessionMedia.estimate("image/png", 1_000_000)).toBe(SessionMedia.IMAGE_TOKENS)
    expect(SessionMedia.estimate("application/pdf", 1_000_000)).toBe(SessionMedia.PDF_TOKENS)
    expect(SessionMedia.estimate("audio/wav", 650_000)).toBe(1_000)
    expect(SessionMedia.estimate("video/mp4", 500_000)).toBe(
      Math.max(SessionMedia.IMAGE_TOKENS, Math.ceil(500_000 / SessionMedia.VIDEO_BASE64_PER_TOKEN)),
    )
    // A video never costs less than one image, however short it is.
    expect(SessionMedia.estimate("video/mp4", 10)).toBe(SessionMedia.IMAGE_TOKENS)
  })

  test("does not count base64 media as text", () => {
    const payload = b64(650_000)
    const part = { type: "media" as const, mediaType: "audio/wav", data: payload }
    // Priced by payload, not by characters: about 1.3k tokens instead of the
    // 216k a text estimate would charge for the same string.
    expect(SessionMedia.estimatePart(part)).toBe(Math.ceil(payload.length / SessionMedia.AUDIO_BASE64_PER_TOKEN))
    expect(SessionMedia.estimatePart(part)).toBeLessThan(payload.length / 100)
  })

  test("text and tool calls keep the text estimate", () => {
    expect(SessionMedia.estimatePart({ type: "text", text: "abcd" })).toBe(1)
    expect(SessionMedia.estimatePart({ type: "tool-call", id: "c", name: "read", input: { path: "a" } })).toBeGreaterThan(0)
  })
})
