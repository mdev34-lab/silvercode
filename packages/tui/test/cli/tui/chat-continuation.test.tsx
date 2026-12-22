/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { chatContinuationPart, parseChatContinuation, isChatContinuation } from "@opencode-ai/schema/chat-continuation"
import { captureFrame, waitFor } from "../../fixture/frame"
import {
  assistantMessage,
  disposeSessionRoutes,
  mountSessionRoute,
  sessionInfo,
  textPart,
  userMessage,
} from "../../fixture/session-route"
import { json } from "../../fixture/tui-sdk"
import { formatTranscript } from "../../../src/util/transcript"

const sessionID = "ses_continue"
afterEach(disposeSessionRoutes)

test("recognizes only chat controls and a standalone period", () => {
  expect(["/continue", "/c", " /cont ", " . \n"].map(parseChatContinuation)).toEqual([
    "command",
    "command",
    "command",
    "dot",
  ])
  expect(["/continue later", "/c\nnext"].map(parseChatContinuation)).toEqual(["invalid-command", "invalid-command"])
  expect(["Done.", "...", "./script", "/continuation", "Use /continue."].map(parseChatContinuation)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  expect(isChatContinuation([{ type: "text", text: "." }])).toBe(false)
  expect(isChatContinuation([chatContinuationPart("dot"), { type: "file" }])).toBe(false)
})

test("submits aliases and periods as continuation events but does not change ordinary prompts", async () => {
  const session = sessionInfo(sessionID)
  const user = userMessage("msg_user", sessionID)
  const history = [{ info: user, parts: [textPart("prt_original", user, "Original request.")] }]
  const harness = await mountSessionRoute({
    width: 100,
    height: 32,
    sessions: [session],
    messages: { [sessionID]: history },
    respond: (request) =>
      request.method === "POST" && request.pathname === `/session/${sessionID}/message`
        ? json({ info: user, parts: [] })
        : undefined,
  })
  await waitFor(harness.app, () => harness.app.captureCharFrame().includes("Original request.") || undefined)
  const pending = () =>
    harness.requests.filter((r) => r.method === "POST" && r.pathname === `/session/${sessionID}/message`)
  const inputs = [
    { text: "/continue", left: 4 },
    { text: "/c" },
    { text: "/cont " },
    { text: "." },
    { text: "Done." },
    { text: "..." },
  ]
  for (const [index, { text, left = 0 }] of inputs.entries()) {
    // Typed aliases exercise slash autocomplete, including an Enter with the cursor mid-command.
    await harness.app.mockInput.typeText(text)
    await captureFrame(harness.app)
    for (let press = 0; press < left; press++) harness.app.mockInput.pressArrow("left")
    harness.app.mockInput.pressEnter()
    await waitFor(harness.app, () => pending().length === index + 1 || undefined, undefined, `missing: ${text}`)
    await captureFrame(harness.app)
  }
  expect(pending().map((request) => JSON.parse(request.body ?? "{}").parts)).toEqual(
    [
      chatContinuationPart("command"),
      chatContinuationPart("command"),
      chatContinuationPart("command"),
      chatContinuationPart("dot"),
      { type: "text", text: "Done." },
      { type: "text", text: "..." },
    ].map((part) => [part]),
  )
})

test("reopening a session keeps the output and skips continuation records in the rendered transcript", async () => {
  const session = sessionInfo(sessionID)
  const user = userMessage("msg_000_user", sessionID)
  const marker = userMessage("msg_001_continue", sessionID, { time: { created: user.time.created + 60_000 } })
  const reply = assistantMessage("msg_002_reply", sessionID, {
    parentID: marker.id,
    finish: "stop",
    time: { created: marker.time.created + 100, completed: marker.time.created + 5000 },
  })
  const rows = [
    { info: user, parts: [textPart("prt_000_user", user, "Original request.")] },
    {
      info: marker,
      parts: [{ id: "prt_001_marker", sessionID, messageID: marker.id, ...chatContinuationPart("dot") }],
    },
    { info: reply, parts: [textPart("prt_002_reply", reply, "Continued response.")] },
  ]
  const harness = await mountSessionRoute({
    width: 100,
    height: 32,
    sessions: [session],
    messages: { [sessionID]: rows },
  })
  const frame = await waitFor(harness.app, () => {
    const frame = harness.app.captureCharFrame()
    return frame.includes("Original request.") && frame.includes("Continued response.") ? frame : undefined
  })
  expect(frame).not.toMatch(/^\s*\.\s*$/m)
  expect(frame.split("\n").find((line) => line.includes("Build · Test Model"))).toContain("5.0s")
  expect(harness.sync.data.part[marker.id]).toEqual(rows[1].parts)
  const exported = formatTranscript(session, rows, { thinking: false, toolDetails: false, assistantMetadata: false })
  expect(exported.match(/^## User$/gm)).toHaveLength(1)
  expect(exported).toContain("Continued response.")
})
