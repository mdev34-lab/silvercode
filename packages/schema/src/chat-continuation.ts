// An explicit user control, stored as a typed marker in the existing part
// payload. No slash token or invented user text needs to be stored.
const kind = "silvercode.chat-continuation"

export type ChatContinuationSource = "command" | "dot"
export const CHAT_CONTINUATION_COMMAND = "continue"
export const CHAT_CONTINUATION_ALIASES = ["c", "cont"] as const
const commands = new Set<string>([CHAT_CONTINUATION_COMMAND, ...CHAT_CONTINUATION_ALIASES])

export function parseChatContinuation(input: string): ChatContinuationSource | "invalid-command" | undefined {
  const text = input.trim()
  if (text === ".") return "dot"
  if (!text.startsWith("/")) return
  const [name, ...args] = text.slice(1).split(/\s+/)
  if (!commands.has(name)) return
  return args.length ? "invalid-command" : "command"
}

export function chatContinuationPart(source: ChatContinuationSource) {
  return { type: "text" as const, text: "", synthetic: true, metadata: { kind, source } }
}

type PartLike = {
  readonly type: string
  readonly text?: string
  readonly synthetic?: boolean
  readonly ignored?: boolean
  readonly metadata?: Readonly<Record<string, unknown>>
}

export function isChatContinuationPart(part: PartLike): boolean {
  return (
    part.type === "text" &&
    part.synthetic === true &&
    !part.ignored &&
    part.text === "" &&
    part.metadata?.kind === kind &&
    (part.metadata.source === "command" || part.metadata.source === "dot")
  )
}

// Whole rows can be hidden only when every part is an internal marker.
export function isChatContinuation(parts: readonly PartLike[] | undefined): boolean {
  return !!parts?.length && parts.every(isChatContinuationPart)
}
