/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { captureSpans } from "../../fixture/frame"
import {
  assistantMessage,
  disposeSessionRoutes,
  mountSessionRoute,
  sessionInfo,
  textPart,
  userMessage,
  waitFor,
} from "../../fixture/session-route"

afterEach(disposeSessionRoutes)

function mountMemoryTools(width: number, tools: { name: string; input: Record<string, unknown> }[]) {
  const id = "ses_memory_tools"
  const user = userMessage("msg_user", id, { agent: "work" })
  const assistant = assistantMessage("msg_z_assistant", id, { agent: "work", mode: "work" })
  const parts = tools.map(
    (tool, index): ToolPart => ({
      id: `prt_memory_${index}`,
      sessionID: id,
      messageID: assistant.id,
      type: "tool",
      tool: tool.name,
      callID: `call_${index}`,
      state: {
        status: "completed",
        input: tool.input,
        output: "memory-output-fixture",
        title: tool.name, // Also covers older persisted calls with raw titles.
        metadata: {},
        time: { start: 1700000000000, end: 1700000001000 },
      },
    }),
  )
  return mountSessionRoute({
    width,
    height: 22,
    sessions: [sessionInfo(id)],
    kv: { activity_groups_expanded: true, generic_tool_output_visibility: true },
    messages: {
      [id]: [
        { info: user, parts: [textPart("prt_user", user, "Remember my editor preference")] },
        { info: assistant, parts },
      ],
    },
  })
}

test("memory tools render native labels without exposing lookup arguments or stored content", async () => {
  const { app } = await mountMemoryTools(78, [
    { name: "memory_search", input: { query: "private-search" } },
    { name: "memory_read", input: { id: "opaque-memory-id" } },
    {
      name: "memory_save",
      input: {
        category: "preference",
        scope: "user",
        topic: "\x1b[31meditor\x1b[0m_theme",
        content: "private-content",
      },
    },
    { name: "memory_update", input: { id: "opaque-memory-id", content: "private-update" } },
    { name: "memory_delete", input: { id: "opaque-memory-id" } },
  ])
  const frame = await waitFor(app, () => {
    const painted = app.captureCharFrame()
    return painted.includes("Archive memory") ? painted : undefined
  })
  for (const label of ["Search memory", "Read memory", "Save memory · Preference / editor theme", "Update memory"]) {
    expect(frame).toContain(label)
  }
  expect(frame).not.toMatch(/memory_(search|read|save|update|delete)|private-|opaque-memory-id|memory-output-fixture/)
  if (process.env.MEMORY_TOOL_CAPTURE)
    await Bun.write(`${process.env.MEMORY_TOOL_CAPTURE}-normal.json`, JSON.stringify(await captureSpans(app)))
})

test("long memory topics stay compact at narrow terminal widths", async () => {
  const { app } = await mountMemoryTools(47, [
    {
      name: "memory_save",
      input: {
        category: "preference",
        scope: "user",
        topic: `editor\n${"very long topic ".repeat(20)}`,
        content: "private-content",
      },
    },
  ])
  const frame = await waitFor(app, () => {
    const painted = app.captureCharFrame()
    return painted.includes("Save memory") ? painted : undefined
  })
  expect(frame.split("\n").find((line) => line.includes("Save memory"))).toMatch(
    /Save memory · Preference \/ editor.*…/,
  )
  expect(frame.match(/very long topic/g)?.length ?? 0).toBeLessThanOrEqual(1)
  expect(frame).not.toContain("private-content")
  if (process.env.MEMORY_TOOL_CAPTURE)
    await Bun.write(`${process.env.MEMORY_TOOL_CAPTURE}-narrow.json`, JSON.stringify(await captureSpans(app)))
})

test("memory topics strip invisible formatting but preserve joined graphemes", async () => {
  const { app } = await mountMemoryTools(78, [
    {
      name: "memory_save",
      input: {
        topic: "edi\u200btor\u2060_👩\u200d💻_می\u200cروم_\u202eend",
        category: "preference",
      },
    },
  ])
  const frame = await waitFor(app, () => {
    const painted = app.captureCharFrame()
    return painted.includes("Save memory") ? painted : undefined
  })
  expect(frame).toContain("Save memory · Preference / editor 👩\u200d💻 می\u200cروم end")
})
