import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LLM, LLMError, Message } from "../../src"
import { Auth, LLMClient } from "../../src/route"
import * as Gemini from "../../src/protocols/gemini"
import * as GoogleInteractions from "../../src/protocols/google-interactions"
import { it } from "../lib/effect"
import { fixedResponse } from "../lib/http"
import { sseEvents } from "../lib/sse"

const gemini = Gemini.route
  .with({
    endpoint: { baseURL: "https://generativelanguage.test/v1beta/" },
    auth: Auth.header("x-goog-api-key", "test"),
  })
  .model({ id: "gemini-2.5-flash" })

const interactions = GoogleInteractions.route
  .with({
    endpoint: { baseURL: "https://generativelanguage.test/v1beta/" },
    auth: Auth.header("x-goog-api-key", "test"),
  })
  .model({ id: "gemini-2.5-flash" })

/**
 * The media MIME of every content block in the lowered input, in order. Only
 * `user_input` and `model_output` steps carry content.
 */
const mimes = (input: GoogleInteractions.GoogleInteractionsBody["input"]) =>
  input.flatMap((step) =>
    "content" in step && step.content !== undefined
      ? step.content.map((part) => ("mime_type" in part ? part.mime_type : part.type))
      : [],
  )

const wav = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA="
const mp4 = "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE="

describe("Gemini media input", () => {
  it.effect("lowers user audio as inline data", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<Gemini.GeminiBody>(
        LLM.request({
          model: gemini,
          messages: [Message.user([{ type: "text", text: "Transcribe." }, { type: "media", mediaType: "audio/wav", data: wav }])],
        }),
      )

      expect(prepared.body.contents).toEqual([
        {
          role: "user",
          parts: [{ text: "Transcribe." }, { inlineData: { mimeType: "audio/wav", data: wav } }],
        },
      ])
    }),
  )

  it.effect("lowers user video as inline data", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<Gemini.GeminiBody>(
        LLM.request({
          model: gemini,
          messages: [Message.user([{ type: "media", mediaType: "video/mp4", data: mp4 }])],
        }),
      )

      expect(prepared.body.contents).toEqual([
        { role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: mp4 } }] },
      ])
    }),
  )

  it.effect("normalizes documented MIME aliases before sending", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<Gemini.GeminiBody>(
        LLM.request({
          model: gemini,
          messages: [
            Message.user([
              { type: "media", mediaType: "audio/x-flac", data: wav },
              { type: "media", mediaType: "video/x-msvideo", data: mp4 },
            ]),
          ],
        }),
      )

      expect(prepared.body.contents).toEqual([
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "audio/flac", data: wav } },
            { inlineData: { mimeType: "video/avi", data: mp4 } },
          ],
        },
      ])
    }),
  )

  it.effect("rejects audio formats Gemini does not document", () =>
    Effect.gen(function* () {
      const error = yield* LLMClient.prepare(
        LLM.request({
          model: gemini,
          messages: [Message.user([{ type: "media", mediaType: "audio/amr", data: wav }])],
        }),
      ).pipe(Effect.flip)

      expect(error).toBeInstanceOf(LLMError)
      expect(error.message).toContain("does not support audio media type audio/amr")
    }),
  )

  it.effect("rejects video formats Gemini does not document", () =>
    Effect.gen(function* () {
      const error = yield* LLMClient.prepare(
        LLM.request({
          model: gemini,
          messages: [Message.user([{ type: "media", mediaType: "video/x-matroska", data: mp4 }])],
        }),
      ).pipe(Effect.flip)

      expect(error.message).toContain("does not support video media type video/x-matroska")
    }),
  )

  it.effect("accepts a data URL whose type is a documented alias of the declared MIME", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<Gemini.GeminiBody>(
        LLM.request({
          model: gemini,
          messages: [
            Message.user([
              { type: "media", mediaType: "audio/x-wav", data: `data:audio/wav;base64,${wav}` },
              { type: "media", mediaType: "video/quicktime", data: `data:video/mov;base64,${mp4}` },
            ]),
          ],
        }),
      )

      expect(prepared.body.contents).toEqual([
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "audio/wav", data: wav } },
            { inlineData: { mimeType: "video/quicktime", data: mp4 } },
          ],
        },
      ])
    }),
  )

  it.effect("rejects a mismatched data URL type for audio", () =>
    Effect.gen(function* () {
      const error = yield* LLMClient.prepare(
        LLM.request({
          model: gemini,
          messages: [Message.user([{ type: "media", mediaType: "audio/wav", data: `data:audio/mp3;base64,${wav}` }])],
        }),
      ).pipe(Effect.flip)

      expect(error.message).toContain("does not match data URL type")
    }),
  )

  it.effect("streams an audio transcription response", () =>
    Effect.gen(function* () {
      const response = yield* LLMClient.generate(LLM.request({ model: gemini, prompt: "Transcribe." })).pipe(
        Effect.provide(
          fixedResponse(
            sseEvents({
              candidates: [{ content: { role: "model", parts: [{ text: "Hello there." }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 34, candidatesTokenCount: 3, totalTokenCount: 37 },
            }),
          ),
        ),
      )

      expect(response.text).toBe("Hello there.")
      expect(response.usage?.inputTokens).toBe(34)
    }),
  )
})

describe("Google Interactions media input", () => {
  it.effect("lowers audio and video as typed content blocks", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<GoogleInteractions.GoogleInteractionsBody>(
        LLM.request({
          model: interactions,
          system: "Be brief.",
          messages: [
            Message.user([
              { type: "text", text: "Summarize." },
              { type: "media", mediaType: "audio/mpeg", data: wav },
              { type: "media", mediaType: "video/quicktime", data: mp4 },
            ]),
          ],
        }),
      )

      expect(prepared.body.input).toEqual([
        {
          type: "user_input",
          content: [
            { type: "text", text: "Summarize." },
            { type: "audio", mime_type: "audio/mpeg", data: wav },
            { type: "video", mime_type: "video/quicktime", data: mp4 },
          ],
        },
      ])
      expect(prepared.body.store).toBe(false)
      expect(prepared.body.system_instruction).toBe("Be brief.")
      expect(prepared.body.stream).toBe(true)
    }),
  )

  it.effect("maps the full documented audio format matrix", () =>
    Effect.gen(function* () {
      const formats = ["audio/wav", "audio/mpeg", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac", "audio/mp4"]
      const prepared = yield* LLMClient.prepare<GoogleInteractions.GoogleInteractionsBody>(
        LLM.request({
          model: interactions,
          messages: [Message.user(formats.map((mediaType) => ({ type: "media" as const, mediaType, data: wav })))],
        }),
      )

      expect(mimes(prepared.body.input)).toEqual([
        "audio/wav",
        "audio/mpeg",
        "audio/aiff",
        "audio/aac",
        "audio/ogg",
        "audio/flac",
        "audio/m4a",
      ])
    }),
  )

  it.effect("maps the full documented video format matrix", () =>
    Effect.gen(function* () {
      const formats = [
        "video/mp4",
        "video/mpeg",
        "video/quicktime",
        "video/avi",
        "video/x-flv",
        "video/webm",
        "video/wmv",
        "video/3gpp",
      ]
      const prepared = yield* LLMClient.prepare<GoogleInteractions.GoogleInteractionsBody>(
        LLM.request({
          model: interactions,
          messages: [Message.user(formats.map((mediaType) => ({ type: "media" as const, mediaType, data: mp4 })))],
        }),
      )

      expect(mimes(prepared.body.input)).toEqual(formats)
    }),
  )

  it.effect("rejects a media format the route does not implement", () =>
    Effect.gen(function* () {
      const error = yield* LLMClient.prepare(
        LLM.request({
          model: interactions,
          messages: [Message.user([{ type: "media", mediaType: "audio/amr", data: wav }])],
        }),
      ).pipe(Effect.flip)

      expect(error.message).toContain("Google Interactions does not support audio media type audio/amr")
    }),
  )

  it.effect("lowers assistant text and tool calls into model_output steps", () =>
    Effect.gen(function* () {
      const prepared = yield* LLMClient.prepare<GoogleInteractions.GoogleInteractionsBody>(
        LLM.request({
          model: interactions,
          messages: [Message.assistant("Done."), Message.user("Next.")],
        }),
      )

      expect(prepared.body.input).toEqual([
        { type: "model_output", content: [{ type: "text", text: "Done." }] },
        { type: "user_input", content: [{ type: "text", text: "Next." }] },
      ])
    }),
  )

  it.effect("streams typed media output and maps usage", () =>
    Effect.gen(function* () {
      const response = yield* LLMClient.generate(LLM.request({ model: interactions, prompt: "Describe." })).pipe(
        Effect.provide(
          fixedResponse(
            sseEvents(
              { event_type: "interaction.created", interaction: { id: "int_1" } },
              { event_type: "step.start", index: 0, step: { type: "model_output" } },
              { event_type: "step.delta", index: 0, delta: { type: "text", text: "A cat." } },
              { event_type: "step.stop", index: 0 },
              {
                event_type: "interaction.completed",
                interaction: {
                  id: "int_1",
                  status: "completed",
                  usage: { total_input_tokens: 120, total_cached_tokens: 20, total_output_tokens: 2, total_tokens: 122 },
                },
              },
            ),
          ),
        ),
      )

      expect(response.text).toBe("A cat.")
      expect(response.usage?.inputTokens).toBe(120)
      expect(response.usage?.cacheReadInputTokens).toBe(20)
      expect(response.usage?.nonCachedInputTokens).toBe(100)
      expect(response.finishReason).toBe("stop")
    }),
  )

  it.effect("surfaces a provider error event on the response", () =>
    Effect.gen(function* () {
      const response = yield* LLMClient.generate(LLM.request({ model: interactions, prompt: "x" })).pipe(
        Effect.provide(
          fixedResponse(sseEvents({ event_type: "error", error: { code: "INVALID_ARGUMENT", message: "bad media" } })),
        ),
      )

      expect(response.finishReason).toBe("error")
      expect(response.events).toContainEqual(
        expect.objectContaining({ type: "provider-error", message: "INVALID_ARGUMENT: bad media" }),
      )
    }),
  )
})
