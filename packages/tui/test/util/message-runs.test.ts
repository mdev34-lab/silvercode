import { describe, expect, test } from "bun:test"
import type { Message, Part } from "@opencode-ai/sdk/v2"
import { messageRuns, runState } from "../../src/util/message-runs"

const session = "ses_runs"

function user(id: string): Message {
  return { id, sessionID: session, role: "user", time: { created: 1 } } as Message
}

function assistant(id: string, options: { agent?: string; model?: string; error?: string } = {}): Message {
  return {
    id,
    sessionID: session,
    role: "assistant",
    agent: options.agent ?? "work",
    providerID: "auto",
    modelID: options.model ?? "free",
    time: { created: 1, completed: 2 },
    ...(options.error === "aborted"
      ? { error: { name: "MessageAbortedError" } }
      : options.error
        ? { error: { name: "APIError", data: { message: "429 Too Many Requests" } } }
        : {}),
  } as Message
}

const text = (id: string): Part => ({ id, sessionID: session, messageID: "x", type: "text", text: "hello" }) as Part
const tool = (id: string): Part => ({ id, sessionID: session, messageID: "x", type: "tool", tool: "read", callID: "c" }) as Part
const reasoning = (id: string): Part => ({ id, sessionID: session, messageID: "x", type: "reasoning", text: "hm" }) as Part

function parts(map: Record<string, Part[]>) {
  return (id: string) => map[id]
}

// Every turn loaded with no parts: the shape a transcript has when the turns
// carry nothing to render, which is what the collapse exists for.
const emptyParts = () => [] as Part[]

describe("message runs (#972)", () => {
  test("three aborted empty turns collapse into one run of three", () => {
    const messages = [user("u1"), assistant("a1", { error: "aborted" }), assistant("a2", { error: "aborted" }), assistant("a3", { error: "aborted" })]
    const runs = messageRuns({ messages, parts: emptyParts })
    expect(runs.get("a1")).toEqual({ count: 3, terminal: false, state: "aborted" })
    expect(runs.get("a2")).toEqual({ count: 3, terminal: false, state: "aborted" })
    expect(runs.get("a3")).toEqual({ count: 3, terminal: true, state: "aborted" })
  })

  test("errored turns collapse the same way and report the error state", () => {
    const messages = [user("u1"), assistant("a1", { error: "api" }), assistant("a2", { error: "api" })]
    const runs = messageRuns({ messages, parts: emptyParts })
    expect(runs.get("a2")).toEqual({ count: 2, terminal: true, state: "error" })
  })

  test("a turn with text stands alone and ends the run", () => {
    const messages = [
      user("u1"),
      assistant("a1", { error: "aborted" }),
      assistant("a2"),
      assistant("a3", { error: "aborted" }),
    ]
    const runs = messageRuns({ messages, parts: parts({ a2: [text("t1")] }) })
    expect(runs.get("a1")).toEqual({ count: 1, terminal: true, state: "aborted" })
    expect(runs.get("a2")).toEqual({ count: 1, terminal: true, state: "complete" })
    expect(runs.get("a3")).toEqual({ count: 1, terminal: true, state: "aborted" })
  })

  test("a tool call or a reasoning block also stands alone", () => {
    const messages = [assistant("a1", { error: "aborted" }), assistant("a2"), assistant("a3")]
    const runs = messageRuns({ messages, parts: parts({ a2: [tool("x1")], a3: [reasoning("r1")] }) })
    expect(runs.get("a1")!.count).toBe(1)
    expect(runs.get("a2")!.count).toBe(1)
    expect(runs.get("a3")!.count).toBe(1)
  })

  test("a model change, an agent change or a state change starts a new run", () => {
    const modelChange = messageRuns({
      messages: [assistant("a1", { error: "aborted" }), assistant("a2", { error: "aborted", model: "smaller" })],
      parts: parts({}),
    })
    expect(modelChange.get("a1")!.count).toBe(1)
    expect(modelChange.get("a2")!.count).toBe(1)

    const agentChange = messageRuns({
      messages: [assistant("a1", { error: "aborted" }), assistant("a2", { error: "aborted", agent: "build" })],
      parts: parts({}),
    })
    expect(agentChange.get("a1")!.count).toBe(1)

    const stateChange = messageRuns({
      messages: [assistant("a1", { error: "aborted" }), assistant("a2", { error: "api" })],
      parts: parts({}),
    })
    expect(stateChange.get("a1")!.count).toBe(1)
    expect(stateChange.get("a2")!.count).toBe(1)
  })

  test("a user turn between aborted turns splits the run", () => {
    const messages = [assistant("a1", { error: "aborted" }), user("u1"), assistant("a2", { error: "aborted" })]
    const runs = messageRuns({ messages, parts: parts({}) })
    expect(runs.get("a1")).toEqual({ count: 1, terminal: true, state: "aborted" })
    expect(runs.get("a2")).toEqual({ count: 1, terminal: true, state: "aborted" })
  })

  test("missing parts cannot establish an empty turn, so it stands alone", () => {
    const messages = [assistant("a1", { error: "aborted" }), assistant("a2", { error: "aborted" })]
    const runs = messageRuns({ messages, parts: (id) => (id === "a2" ? undefined : []) })
    expect(runs.get("a1")!.count).toBe(1)
    expect(runs.get("a2")!.count).toBe(1)
  })

  test("runState reads the abort separately from other errors", () => {
    expect(runState({} as Pick<Message, "error">)).toBe("complete")
    expect(runState({ error: { name: "MessageAbortedError" } } as Pick<Message, "error">)).toBe("aborted")
    expect(runState({ error: { name: "APIError" } } as Pick<Message, "error">)).toBe("error")
  })
})
