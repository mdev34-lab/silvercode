import { afterEach, expect, test } from "bun:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import {
  BASE,
  assistantMessage,
  disposeSessionRoutes,
  mountSessionRoute,
  sessionInfo,
  textPart,
  userMessage,
  waitFor,
} from "../../fixture/session-route"

const SESSION = "ses_question_activity"
const QUESTION = "Which report format should I use?"
const ANSWER = "Plain text"
const REQUEST = "Prepare the report."
const user = userMessage("msg_001", SESSION, { agent: "work" })
const assistant = assistantMessage("msg_002", SESSION, { agent: "work", mode: "work", parentID: user.id })

function tool(id: string, name: string, input: Record<string, unknown>, start: number, metadata = {}): ToolPart {
  return {
    id,
    sessionID: SESSION,
    messageID: assistant.id,
    type: "tool",
    tool: name,
    callID: id,
    state: { status: "completed", input, output: "", title: "", metadata, time: { start, end: start + 1000 } },
  }
}

const examples = [
  tool("prt_001", "read", { filePath: "src/report.ts" }, BASE + 1000),
  tool("prt_002", "read", { filePath: "src/format.ts" }, BASE + 2000),
  tool("prt_003", "question", { questions: [{ question: QUESTION }] }, BASE + 3000, { answers: [[ANSWER]] }),
  tool("prt_004", "read", { filePath: "src/output.ts" }, BASE + 5000),
  tool("prt_005", "read", { filePath: "src/render.ts" }, BASE + 6000),
]

afterEach(disposeSessionRoutes)

async function transcript(parts: ToolPart[], ready: string) {
  const { app } = await mountSessionRoute({
    width: 96,
    height: 32,
    sessions: [sessionInfo(SESSION, { title: "Report format" })],
    messages: {
      [SESSION]: [
        { info: user, parts: [textPart("prt_user", user, REQUEST)] },
        { info: assistant, parts },
      ],
    },
  })
  return waitFor(app, () => {
    const frame = app.captureCharFrame()
    return frame.includes(ready) ? frame : undefined
  })
}

test("shows an answered question without creating a Work group", async () => {
  const frame = await transcript([examples[2]!], REQUEST)
  expect(frame).toContain("# Questions")
  expect(frame).toContain(QUESTION)
  expect(frame).toContain(ANSWER)
  expect(frame).not.toMatch(/(?:Worked for|Working\.\.\.|\d+ tool calls?)/)
})

test("keeps Questions between two collapsed runs of ordinary work", async () => {
  const frame = await transcript(examples, "Explored 2 files")
  const question = frame.indexOf("# Questions")
  expect(question).toBeGreaterThan(frame.indexOf("Explored 2 files"))
  expect(frame.lastIndexOf("Explored 2 files")).toBeGreaterThan(question)
  expect(frame).toContain(QUESTION)
  expect(frame).toContain(ANSWER)
  expect(frame).not.toContain("1 tool call")
  expect(frame).not.toContain("src/report.ts")
  expect(frame).not.toContain("src/render.ts")
})
