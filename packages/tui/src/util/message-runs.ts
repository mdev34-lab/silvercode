import type { AssistantMessage, Message, Part } from "@opencode-ai/sdk/v2"

// A run is the consecutive assistant turns that share one footer: same agent,
// same provider/model and the same terminal state, with nothing between them
// that the transcript already shows on its own. Text, a tool call, a reasoning
// block, a model change, a state change or a user turn all end a run, so a
// turn carrying any of those is a run of one and never joins a neighbour.
//
// The footer itself paints on the last turn of the run; the count it reports is
// how many turns that run covers. This is what turns three aborted retries into
// one `interrupted x3` footer instead of three footers.

export type RunState = "aborted" | "error" | "complete"

export type Run = {
  /** Turns in this run, including the one this entry describes. */
  count: number
  /** Whether this message is the turn that paints the footer. */
  terminal: boolean
  state: RunState
}

export function runState(message: { error?: AssistantMessage["error"] }): RunState {
  const error = message.error
  if (!error) return "complete"
  if (error.name === "MessageAbortedError") return "aborted"
  return "error"
}

function empty(parts: readonly Part[] | undefined) {
  if (!parts) return false
  return !parts.some((part) => part.type === "text" || part.type === "tool" || part.type === "reasoning")
}

function key(message: AssistantMessage) {
  return [message.agent ?? "", message.providerID ?? "", message.modelID ?? "", runState(message)].join("\u0000")
}

/**
 * Run membership for every assistant message in the transcript, keyed by
 * message id. User turns and anything the transcript renders on its own end a
 * run, so they never appear here.
 */
export function messageRuns(input: {
  messages: readonly Message[]
  parts: (id: string) => readonly Part[] | undefined
}): Map<string, Run> {
  const runs = new Map<string, Run>()
  let current: { key: string; ids: string[]; state: RunState } | undefined

  const close = () => {
    if (!current) return
    current.ids.forEach((id, index) => {
      runs.set(id, { count: current!.ids.length, terminal: index === current!.ids.length - 1, state: current!.state })
    })
    current = undefined
  }

  for (const message of input.messages) {
    if (message.role !== "assistant") {
      close()
      continue
    }
    const state = runState(message)
    const next = key(message)
    // A turn with visible content stands alone: the transcript already shows it,
    // so collapsing it with a neighbour would hide its own footer.
    const joinable = empty(input.parts(message.id))
    if (!joinable) {
      close()
      runs.set(message.id, { count: 1, terminal: true, state })
      continue
    }
    if (current && current.key === next) {
      current.ids.push(message.id)
      continue
    }
    close()
    current = { key: next, ids: [message.id], state }
  }
  close()
  return runs
}
