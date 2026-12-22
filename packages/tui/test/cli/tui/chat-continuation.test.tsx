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

test("palette continuation sends only the marker and leaves draft text and clipboard attachment in the editor", async () => {
  const session = sessionInfo(sessionID)
  const user = userMessage("msg_user", sessionID)
  const png = "iVBORw0KGgo="
  const harness = await mountSessionRoute({
    width: 100,
    height: 32,
    sessions: [session],
    messages: { [sessionID]: [{ info: user, parts: [textPart("prt_original", user, "Original request.")] }] },
    clipboard: { read: async () => ({ mime: "image/png", data: png }) },
    respond: (request) =>
      request.method === "POST" && request.pathname === `/session/${sessionID}/message`
        ? json({ info: user, parts: [] })
        : undefined,
  })
  const pending = () =>
    harness.requests.filter((r) => r.method === "POST" && r.pathname === `/session/${sessionID}/message`)
  const frame = () => harness.app.captureCharFrame()
  await waitFor(harness.app, () => frame().includes("Original request.") || undefined)
  await harness.app.mockInput.typeText("Saved draft text. ")
  harness.app.mockInput.pressKey("v", { ctrl: true })
  await waitFor(harness.app, () => frame().includes("[Image 1]") || undefined)
  harness.keymap().dispatchCommand("command.palette.show")
  await waitFor(harness.app, () => (frame().includes("Commands") && frame().includes("Search")) || undefined)
  await harness.app.mockInput.typeText("Continue conversation")
  await waitFor(harness.app, () => frame().includes("Continue conversation") || undefined)
  harness.app.mockInput.pressEnter()
  await waitFor(harness.app, () => pending().length === 1 || undefined)
  expect(JSON.parse(pending()[0].body ?? "{}").parts).toEqual([chatContinuationPart("command")])
  await waitFor(
    harness.app,
    () => (frame().includes("Saved draft text.") && frame().includes("[Image 1]")) || undefined,
  )
  expect(pending()).toHaveLength(1)

  harness.app.mockInput.pressEnter()
  await waitFor(harness.app, () => pending().length === 2 || undefined)
  const parts = JSON.parse(pending()[1].body ?? "{}").parts
  expect(parts).toHaveLength(2)
  expect(parts).toContainEqual({ type: "text", text: expect.stringContaining("Saved draft text.") })
  expect(parts).toContainEqual(
    expect.objectContaining({
      type: "file",
      mime: "image/png",
      url: `data:image/png;base64,${png}`,
    }),
  )
})

test("a continuation with plugin-provided text and a file only hides its markers from render and export", async () => {
  const session = sessionInfo(sessionID)
  const user = userMessage("msg_000_user", sessionID)
  const mixed = userMessage("msg_001_mixed", sessionID, { time: { created: user.time.created + 60_000 } })
  const attachmentOnly = userMessage("msg_002_attachment", sessionID, { time: { created: user.time.created + 61_000 } })
  const file = (msg: typeof user, name: string) => ({
    id: `prt_${name}`,
    sessionID,
    messageID: msg.id,
    type: "file" as const,
    filename: name,
    mime: "application/pdf",
    url: "data:application/pdf;base64,AA==",
  })
  const marker = (msg: typeof user) => ({
    id: `prt_marker_${msg.id}`,
    sessionID,
    messageID: msg.id,
    ...chatContinuationPart("dot"),
  })
  const rows = [
    { info: user, parts: [textPart("prt_000_user", user, "Original request.")] },
    {
      info: mixed,
      parts: [
        marker(mixed),
        textPart("prt_plugin", mixed, "Plugin context remains visible."),
        file(mixed, "notes.pdf"),
      ],
    },
    { info: attachmentOnly, parts: [marker(attachmentOnly), file(attachmentOnly, "appendix.pdf")] },
  ]
  const harness = await mountSessionRoute({
    width: 100,
    height: 34,
    sessions: [session],
    messages: { [sessionID]: rows },
  })
  const frame = await waitFor(harness.app, () => {
    const value = harness.app.captureCharFrame()
    return ["Original request.", "Plugin context remains visible.", "notes.pdf", "appendix.pdf"].every((text) =>
      value.includes(text),
    )
      ? value
      : undefined
  })
  expect(frame).not.toContain("silvercode.chat-continuation")
  expect(harness.sync.data.part[mixed.id]).toEqual(rows[1].parts)
  const exported = formatTranscript(session, rows, { thinking: false, toolDetails: false, assistantMetadata: false })
  expect(exported.match(/^## User$/gm)).toHaveLength(3)
  expect(exported).toContain("Plugin context remains visible.")
  expect(exported).toContain("Attachment: notes.pdf")
  expect(exported).toContain("Attachment: appendix.pdf")
  expect(exported).not.toContain("data:application/pdf")
  expect(exported).not.toContain("silvercode.chat-continuation")
})
