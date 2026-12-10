/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { frameOf, mountSessionRoute, sessionInfo, waitFor } from "../../fixture/session-route"

/**
 * Child-session arrow navigation (#851).
 *
 * The subagent footer labels the arrows "Parent up / Prev left / Next right",
 * so the keys have to mean what the labels say: left moves to the previous
 * child, right to the next one, and up to the parent. Arrow navigation must
 * also never undo a tab the user closed - routing to a closed child used to
 * reopen that child's tab.
 *
 * The setup mirrors the report: children a, b and c sorted by id, b active,
 * and c's tab closed, so the strip reads [parent, b, a].
 */

const PARENT = "ses_parent"
const A = "ses_child_a"
const B = "ses_child_b"
const C = "ses_child_c"

type Env = Awaited<ReturnType<typeof mountSessionRoute>>

async function mount() {
  return await mountSessionRoute({
    width: 120,
    height: 40,
    tabs: true,
    sessions: [
      sessionInfo(PARENT, { title: "Parent session" }),
      sessionInfo(A, { parentID: PARENT, title: "Child A" }),
      sessionInfo(B, { parentID: PARENT, title: "Child B" }),
      sessionInfo(C, { parentID: PARENT, title: "Child C" }),
    ],
  })
}

// The session the route is on, so an assertion can name where a key landed.
function active(env: Env) {
  const data = env.route().data
  return data.type === "session" ? data.sessionID : data.type
}

// Opens a session and waits until the route and the tab strip caught up.
async function go(env: Env, sessionID: string) {
  env.navigate(sessionID)
  await waitFor(env.app, () => (active(env) === sessionID ? true : undefined))
  await waitFor(env.app, () => (env.tabs().open.includes(sessionID) ? true : undefined))
}

// Presses an arrow and waits for the route to settle on a different session.
async function pressArrow(env: Env, direction: "up" | "left" | "right") {
  const before = active(env)
  env.app.mockInput.pressArrow(direction)
  await waitFor(env.app, () => (active(env) !== before ? true : undefined))
}

describe("child session arrow navigation", () => {
  test("left and right walk the children in the labeled direction", async () => {
    const env = await mount()
    try {
      // Open the children in turn, close c's tab, and come back to b: the strip
      // reads [parent, b, a] with b active, exactly as in the report.
      await go(env, B)
      await go(env, C)
      await go(env, A)
      env.tabs().close(C)
      await go(env, B)
      expect(env.tabs().open).toEqual([PARENT, B, A])

      // The footer advertises the keys it binds.
      const frame = await frameOf(env.app)
      expect(frame).toContain("Prev")
      expect(frame).toContain("Next")

      // LEFT is "Prev": it lands on the previous child, not on the next one.
      await pressArrow(env, "left")
      expect(active(env)).toBe(A)

      // RIGHT is "Next": it walks forward through the siblings.
      await pressArrow(env, "right")
      expect(active(env)).toBe(B)

      // The closed child is skipped, and its tab stays closed.
      await pressArrow(env, "right")
      expect(active(env)).toBe(A)
      expect(env.tabs().open).toEqual([PARENT, B, A])
    } finally {
      env.app.renderer.destroy()
    }
  })

  test("arrow navigation never reopens a closed child tab", async () => {
    const env = await mount()
    try {
      await go(env, B)
      await go(env, C)
      await go(env, A)
      env.tabs().close(C)
      await go(env, B)
      expect(env.tabs().open).toEqual([PARENT, B, A])

      // Every arrow that could reach the closed child skips it instead, and
      // the closed tab is never reopened on the way.
      await pressArrow(env, "left")
      expect(active(env)).toBe(A)
      expect(env.tabs().open).toEqual([PARENT, B, A])

      await pressArrow(env, "right")
      expect(active(env)).toBe(B)
      expect(env.tabs().open).toEqual([PARENT, B, A])

      await pressArrow(env, "right")
      expect(active(env)).toBe(A)
      expect(env.tabs().open).toEqual([PARENT, B, A])

      // The strip on screen never lists the closed child.
      expect(await frameOf(env.app)).not.toContain("Child C")
    } finally {
      env.app.renderer.destroy()
    }
  })

  test("up still reaches the parent session", async () => {
    const env = await mount()
    try {
      await go(env, B)
      await go(env, C)
      await go(env, A)
      env.tabs().close(C)
      await go(env, B)

      await pressArrow(env, "up")
      expect(active(env)).toBe(PARENT)
    } finally {
      env.app.renderer.destroy()
    }
  })

  test("the parent session keeps its arrows for the prompt", async () => {
    const env = await mount()
    try {
      // The parent session has no siblings to walk, so the arrows stay with
      // the prompt: the caret moves and the text is edited in place.
      await env.app.mockInput.typeText("hello")
      await waitFor(env.app, () => (env.app.captureCharFrame().includes("hello") ? true : undefined))
      env.app.mockInput.pressArrow("left")
      await env.app.mockInput.typeText("X")
      await waitFor(env.app, () => (env.app.captureCharFrame().includes("hellXo") ? true : undefined))
      expect(active(env)).toBe(PARENT)
    } finally {
      env.app.renderer.destroy()
    }
  })
})
