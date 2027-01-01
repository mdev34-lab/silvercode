import { describe, expect, test } from "bun:test"
import { Media } from "@opencode-ai/schema/media"

const profile = (npm: string, audio: boolean, video = false) => ({
  capabilities: { input: { audio, video } },
  api: { npm },
})

describe("Media capability", () => {
  test("gemini generate content and interactions declare audio and video", () => {
    expect(Media.forProtocol("gemini")?.id).toBe("gemini-generate-content")
    expect(Media.forProtocol("gemini-generate-content")?.id).toBe("gemini-generate-content")
    expect(Media.forProtocol("google-interactions")?.id).toBe("google-interactions")
    expect(Media.supportsAny(Media.forProtocol("gemini"), "audio")).toBe(true)
    expect(Media.supportsAny(Media.forProtocol("gemini"), "video")).toBe(true)
    expect(Media.supportsAny(Media.forProtocol("google-interactions"), "audio")).toBe(true)
    expect(Media.supportsAny(Media.forProtocol("google-interactions"), "video")).toBe(true)
  })

  test("openai-compatible routes implement audio but never video", () => {
    const adapter = Media.forPackage("@ai-sdk/openai-compatible")
    expect(Media.supportsAny(adapter, "audio")).toBe(true)
    expect(Media.supportsAny(adapter, "video")).toBe(false)
  })

  test("openai responses, anthropic, and bedrock claim no audio or video", () => {
    for (const npm of ["@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/amazon-bedrock"]) {
      const adapter = Media.forPackage(npm)
      expect(Media.supportsAny(adapter, "audio")).toBe(false)
      expect(Media.supportsAny(adapter, "video")).toBe(false)
    }
  })

  test("unknown protocols and packages claim no media support", () => {
    expect(Media.forProtocol("mystery")).toBeUndefined()
    expect(Media.forPackage("@example/mystery")).toBeUndefined()
    expect(Media.supportsAny(undefined, "audio")).toBe(false)
  })

  test("openai-compatible audio is limited to wav and mp3", () => {
    const adapter = Media.forPackage("@ai-sdk/openai-compatible")!
    expect(Media.wireMime(adapter, "audio", "audio/wav")).toBe("audio/wav")
    expect(Media.wireMime(adapter, "audio", "audio/mpeg")).toBe("audio/mpeg")
    expect(Media.wireMime(adapter, "audio", "audio/flac")).toBeUndefined()
    expect(Media.wireMime(adapter, "audio", "audio/ogg")).toBeUndefined()
    expect(Media.wireMime(adapter, "audio", "audio/aac")).toBeUndefined()
  })

  test("gemini accepts the documented audio formats", () => {
    const adapter = Media.forProtocol("gemini")!
    for (const mime of ["audio/wav", "audio/mpeg", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac", "audio/mp4"]) {
      expect(Media.wireMime(adapter, "audio", mime)).toBeString()
    }
    expect(Media.wireMime(adapter, "audio", "audio/wave")).toBe("audio/wav")
    expect(Media.wireMime(adapter, "audio", "audio/x-flac")).toBe("audio/flac")
    expect(Media.wireMime(adapter, "audio", "audio/mp4")).toBe("audio/m4a")
  })

  test("gemini accepts the documented video formats", () => {
    const adapter = Media.forProtocol("gemini")!
    for (const mime of [
      "video/mp4",
      "video/mpeg",
      "video/quicktime",
      "video/avi",
      "video/x-flv",
      "video/webm",
      "video/wmv",
      "video/3gpp",
    ]) {
      expect(Media.wireMime(adapter, "video", mime)).toBeString()
    }
    expect(Media.wireMime(adapter, "video", "video/x-msvideo")).toBe("video/avi")
    expect(Media.wireMime(adapter, "video", "video/x-ms-wmv")).toBe("video/wmv")
    expect(Media.wireMime(adapter, "video", "video/mkv")).toBeUndefined()
  })

  test("wireMime normalizes parameters and case", () => {
    const adapter = Media.forProtocol("gemini")!
    expect(Media.wireMime(adapter, "audio", "AUDIO/WAV; codecs=1")).toBe("audio/wav")
    expect(Media.wireMime(adapter, "video", "video/mp4")).toBe("video/mp4")
  })

  test("kindOf splits media from other types", () => {
    expect(Media.kindOf("audio/mpeg")).toBe("audio")
    expect(Media.kindOf("video/mp4; codecs=avc1")).toBe("video")
    expect(Media.kindOf("image/png")).toBeUndefined()
    expect(Media.kindOf("application/pdf")).toBeUndefined()
  })

  test("omni requires both the model claim and an audio adapter", () => {
    expect(Media.omni(profile("@ai-sdk/google", true))).toBe(true)
    expect(Media.omni(profile("@ai-sdk/openai-compatible", true))).toBe(true)
  })

  test("a model claim without an audio-capable adapter is not omni", () => {
    expect(Media.omni(profile("@ai-sdk/openai", true))).toBe(false)
    expect(Media.omni(profile("@ai-sdk/anthropic", true))).toBe(false)
    expect(Media.omni(profile("@example/unknown", true))).toBe(false)
  })

  test("an audio-capable adapter without the model claim is not omni", () => {
    expect(Media.omni(profile("@ai-sdk/google", false))).toBe(false)
    expect(Media.omni({ capabilities: { input: {} }, api: { npm: "@ai-sdk/google" } })).toBe(false)
    expect(Media.omni({ api: { npm: "@ai-sdk/google" } })).toBe(false)
    expect(Media.omni(undefined)).toBe(false)
    expect(Media.omni(null)).toBe(false)
  })

  test("video-only support never qualifies as omni", () => {
    expect(Media.omni(profile("@ai-sdk/google", false, true))).toBe(false)
    expect(Media.effective(Media.selection(profile("@ai-sdk/google", false, true)), "video")).toBe(true)
    expect(Media.effective(Media.selection(profile("@ai-sdk/google", false, true)), "audio")).toBe(false)
  })

  test("video capability without a video adapter is not effective", () => {
    expect(Media.effective(Media.selection(profile("@ai-sdk/openai-compatible", false, true)), "video")).toBe(false)
  })

  test("every declared MIME appears in the union of adapters", () => {
    const all = Media.allMimes()
    expect(all).toContain("audio/wav")
    expect(all).toContain("video/mp4")
    expect(all).toContain("audio/mpeg")
  })
})
