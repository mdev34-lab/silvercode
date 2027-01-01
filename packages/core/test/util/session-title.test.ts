import { describe, expect, test } from "bun:test"
import { SessionTitle } from "@opencode-ai/core/util/session-title"

const created = new Date(2026, 11, 9, 20, 22, 37).getTime()

// The fallback follows the machine locale, so assertions compare against the
// same formatter instead of hard-coding one locale's spelling.
const formatted = (time: number, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, options).format(time)

describe("SessionTitle.fallback", () => {
  test("formats the creation time in the local locale without milliseconds or timezone", () => {
    const title = SessionTitle.fallback({ time: created })

    expect(title).toBe(`New session - ${formatted(created, { dateStyle: "medium", timeStyle: "short" })}`)
    expect(title).not.toContain("T")
    expect(title).not.toContain("Z")
    expect(title).not.toMatch(/\.\d{3}/)
  })

  test("keeps the child prefix for sessions created by a subagent", () => {
    expect(SessionTitle.fallback({ time: created, parentID: "ses_parent" })).toBe(
      `Child session - ${formatted(created, { dateStyle: "medium", timeStyle: "short" })}`,
    )
  })

  test("adds seconds only when another session already holds the minute title", () => {
    const minute = SessionTitle.fallback({ time: created })
    const collision = SessionTitle.fallback({ time: created + 1_000, taken: true })

    expect(SessionTitle.fallback({ time: created + 1_000, taken: false })).toBe(minute)
    expect(collision).toBe(`New session - ${formatted(created + 1_000, { dateStyle: "medium", timeStyle: "medium" })}`)
    expect(collision).not.toBe(SessionTitle.fallback({ time: created + 1_000 }))
  })

  test("pins the friendly shape in en-US", () => {
    const time = Date.UTC(2026, 11, 9, 20, 22, 37)
    const format = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" })

    expect(`New session - ${format.format(time)}`).toBe("New session - Dec 9, 2026, 8:22 PM")
  })
})

describe("SessionTitle.isDefault", () => {
  test("recognizes friendly parent and child fallback titles", () => {
    expect(SessionTitle.isDefault(SessionTitle.fallback({ time: created }))).toBeTrue()
    expect(SessionTitle.isDefault(SessionTitle.fallback({ time: created, parentID: "ses_parent" }))).toBeTrue()
    expect(
      SessionTitle.isDefault(`New session - ${formatted(created, { dateStyle: "medium", timeStyle: "medium" })}`),
    ).toBeTrue()
  })

  test("still recognizes titles written with the raw ISO timestamp", () => {
    expect(SessionTitle.isDefault("New session - 2026-06-06T12:34:56.789Z")).toBeTrue()
    expect(SessionTitle.isDefault("Child session - 2026-06-06T12:34:56.789Z")).toBeTrue()
  })

  test("keeps manually assigned titles", () => {
    expect(SessionTitle.isDefault("Fix the login flow")).toBeFalse()
    expect(SessionTitle.isDefault("New session - custom")).toBeFalse()
    expect(SessionTitle.isDefault("New session - notes from standup")).toBeFalse()
    expect(SessionTitle.isDefault("Child session - @explore subagent")).toBeFalse()
    expect(SessionTitle.isDefault("New session - session notes")).toBeFalse()
    expect(SessionTitle.isDefault("New session")).toBeFalse()
  })

  test("recognizes friendly titles across machine locales", () => {
    const time = Date.UTC(2026, 11, 9, 20, 22, 37)

    for (const locale of ["en-US", "en-GB", "pt-BR", "de-DE", "fr-FR", "ja-JP", "zh-CN", "ko-KR", "ar-EG", "hi-IN"]) {
      for (const timeStyle of ["short", "medium"] as const) {
        const title = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle }).format(time)
        expect(SessionTitle.isDefault(`New session - ${title}`)).toBeTrue()
      }
    }
  })

  test("does not mistake manual titles containing a year and clock for fallbacks", () => {
    expect(SessionTitle.isDefault("New session - meeting 2026 at 10:30")).toBeFalse()
    expect(SessionTitle.isDefault("New session - Meeting 9, 2026, 10:30")).toBeFalse()
    expect(SessionTitle.isDefault("Child session - notes from 2026 meeting at 10:30")).toBeFalse()
    expect(SessionTitle.isDefault("New session - 2026 at 10:30")).toBeFalse()
  })
})
