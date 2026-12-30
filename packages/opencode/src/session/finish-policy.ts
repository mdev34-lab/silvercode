import type { Agent } from "@/agent/agent"
import type { SessionV1 } from "@opencode-ai/core/v1/session"

export function conversationalFinish(
  agent: Pick<Agent.Info, "name" | "native" | "mode" | "finishTool"> | undefined,
  session: { parentID?: string },
) {
  return (
    agent?.name === "work" &&
    agent.native &&
    agent.mode === "primary" &&
    agent.finishTool === undefined &&
    !session.parentID
  )
}

const CONVERSATIONAL_TOOLS = new Set(["tool_search", "tool_search_regex", "memory_search", "memory_read"])

export function canEndWithText(last: SessionV1.WithParts | undefined, turn: readonly SessionV1.WithParts[]) {
  if (last?.info.role !== "assistant" || last.info.finish !== "stop" || last.info.error !== undefined) return false
  if (!last.parts.some((part) => part.type === "text" && !part.synthetic && !part.ignored && part.text.trim()))
    return false
  // A discovery-only exchange can still be a direct answer. Other tools, and
  // failed discovery calls, keep the existing finish/nudge and review paths.
  return turn.every(
    (message) =>
      message.info.role !== "assistant" ||
      message.parts.every(
        (part) => part.type !== "tool" || (CONVERSATIONAL_TOOLS.has(part.tool) && part.state.status === "completed"),
      ),
  )
}
