import { describe, expect, test } from "bun:test"
import { SessionTitle } from "@opencode-ai/core/util/session-title"
import { isDefaultTitle } from "../../src/util/session"

const created = new Date(2026, 11, 9, 20, 22, 37).getTime()

describe("util.session", () => {
  test("recognizes generated parent and child titles", () => {
    expect(isDefaultTitle("New session - 2026-06-06T12:34:56.789Z")).toBeTrue()
    expect(isDefaultTitle("Child session - 2026-06-06T12:34:56.789Z")).toBeTrue()
    expect(isDefaultTitle("New session - custom")).toBeFalse()
  })

  test("recognizes the friendly fallback titles the session service stores", () => {
    expect(isDefaultTitle(SessionTitle.fallback({ time: created }))).toBeTrue()
    expect(isDefaultTitle(SessionTitle.fallback({ time: created, parentID: "ses_parent" }))).toBeTrue()
    expect(isDefaultTitle(SessionTitle.fallback({ time: created, taken: true }))).toBeTrue()
  })

  test("keeps manually assigned titles", () => {
    expect(isDefaultTitle("Fix the login flow")).toBeFalse()
    expect(isDefaultTitle("New session - debug the flaky test")).toBeFalse()
  })
})
