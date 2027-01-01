import { expect, test } from "bun:test"
import { LLM, Message, SystemPart } from "@opencode-ai/llm"
import * as Gemini from "@opencode-ai/llm/protocols/gemini"
import { SessionCompaction } from "@opencode-ai/core/session/compaction"

test("compaction prompt preserves detailed work state and relevant files", () => {
  const prompt = SessionCompaction.buildPrompt({ context: ["conversation history"] })

  expect(prompt).toStartWith(
    "Here is the conversation so far:\n\n<conversation>\nconversation history\n</conversation>",
  )
  expect(prompt.indexOf("</conversation>")).toBeLessThan(prompt.indexOf("Create a new anchored summary"))
  expect(prompt).toContain("conversation history in the <conversation> tags above")
  expect(prompt).toContain("## Work State\n### Completed")
  expect(prompt).toContain("### Active")
  expect(prompt).toContain("### Blocked")
  expect(prompt).toContain("## Relevant Files")
})

test("compaction prompt gives update instructions for a prior summary", () => {
  const prompt = SessionCompaction.buildPrompt({
    context: ["new conversation"],
    previousSummary: "existing summary",
  })

  expect(prompt.indexOf("<conversation>")).toBeLessThan(prompt.indexOf("<prior-summary>"))
  expect(prompt.indexOf("</prior-summary>")).toBeLessThan(prompt.indexOf("The <prior-summary> summarizes"))
  expect(prompt).toContain(
    "Carry forward objectives, constraints, user directives, decisions, and parallel workstreams from the <prior-summary>",
  )
  expect(prompt).toContain('Move completed work from "Active" to "Completed".')
  expect(prompt).toContain('Update "Objective" and "Next Move" to reflect the current work state.')
})

test("compaction describes tool media without embedding base64", () => {
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
  const serialized = SessionCompaction.serializeToolContent([
    { type: "text", text: "Image read successfully" },
    {
      type: "file",
      uri: `data:image/png;base64,${base64}`,
      mime: "image/png",
      name: "pixel.png",
    },
  ])

  expect(serialized).toBe("Image read successfully\n[Attached image/png: pixel.png]")
  expect(serialized).not.toContain(base64)
})

test("compaction prices audio and video by payload instead of base64 length", () => {
  const payload = "A".repeat(650_000)
  const request = LLM.request({
    model: Gemini.route.with({ provider: "test", endpoint: { baseURL: "https://test.invalid/" } }).model({ id: "m" }),
    prompt: "Transcribe.",
    messages: [
      Message.user([
        { type: "text", text: "Transcribe." },
        { type: "media", mediaType: "audio/wav", data: payload, filename: "clip.wav" },
      ]),
    ],
  })

  const estimated = SessionCompaction.estimateRequest(request)
  // The payload is 650k characters — 162k tokens if counted as text. Priced as
  // audio it is 1k tokens, so the request is still nowhere near a compaction.
  expect(estimated).toBeLessThan(2_000)
  expect(estimated).toBeGreaterThanOrEqual(1_000)
})

test("compaction counts text as text", () => {
  const request = LLM.request({
    model: Gemini.route.with({ provider: "test", endpoint: { baseURL: "https://test.invalid/" } }).model({ id: "m" }),
    system: [SystemPart.make("abcd".repeat(25))],
    prompt: "abcd",
  })

  // 100 characters of system prompt and 4 of user text at 4 characters per token.
  expect(SessionCompaction.estimateRequest(request)).toBe(26)
})

test("compaction labels audio and video attachments by kind", () => {
  const audio = SessionCompaction.serializeToolContent([
    { type: "file", uri: "data:audio/wav;base64,AAAA", mime: "audio/wav", name: "clip.wav" },
  ])
  const video = SessionCompaction.serializeToolContent([
    { type: "file", uri: "data:video/mp4;base64,AAAA", mime: "video/mp4", name: "clip.mp4" },
  ])

  expect(audio).toBe("[Attached audio audio/wav: clip.wav]")
  expect(video).toBe("[Attached video video/mp4: clip.mp4]")
})
