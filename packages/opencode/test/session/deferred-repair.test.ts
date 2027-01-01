import { describe, expect, test } from "bun:test"
import { deferredRepair } from "../../src/session/llm/deferred-repair"

describe("deferred tool repair (#963)", () => {
  test("a tool the request could carry nothing about is left to the generic repair", () => {
    expect(deferredRepair({ name: "websearch", deferred: false, denied: false, disabled: false })).toBeUndefined()
  })

  test("a deferred tool that is neither denied nor disabled is discovered and retried", () => {
    expect(deferredRepair({ name: "websearch", deferred: true, denied: false, disabled: false })).toEqual({
      kind: "discover",
    })
  })

  test("a tool the user disabled for this conversation is refused with the reason, not a retry", () => {
    const decision = deferredRepair({ name: "websearch", deferred: true, denied: false, disabled: true })
    expect(decision?.kind).toBe("refuse")
    expect(decision?.kind === "refuse" && decision.message).toContain("websearch")
    expect(decision?.kind === "refuse" && decision.message).toContain("disabled for this conversation")
    // The model must not be told the tool is loaded and waiting: discovery cannot
    // unlock it, so the message refuses instead of inviting a retry.
    expect(decision?.kind === "refuse" && decision.message).not.toContain("has been loaded")
    expect(decision?.kind === "refuse" && decision.message).toContain("do not call it again")
  })

  test("a permission-denied tool keeps the generic repair message", () => {
    expect(deferredRepair({ name: "websearch", deferred: true, denied: true, disabled: false })).toBeUndefined()
  })

  test("when a tool is both denied and user-disabled, the user's own disable is the reason given", () => {
    expect(deferredRepair({ name: "websearch", deferred: true, denied: true, disabled: true })?.kind).toBe("refuse")
  })
})
