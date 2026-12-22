import path from "path"
import { mkdirSync } from "fs"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import { ProjectV2 } from "@opencode-ai/core/project"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { compact, words, type Note, type Store } from "./store"
import { technical } from "./learning"
import { ShellID } from "@/tool/shell/id"

export function enabled() {
  return (
    process.env.SILVERCODE_MEMORY === "on" ||
    (process.env.SILVERCODE_MEMORY !== "off" && process.env.NODE_ENV !== "test")
  )
}

let store: Store | undefined

export function access<A>(run: (store: Store) => A | PromiseLike<A>) {
  return Effect.tryPromise<A, Error>({
    try: async (): Promise<A> => {
      if (!enabled()) throw new Error("Silvercode memory is disabled")
      if (!store) {
        const { Store } = await import("./store")
        const dir = path.join(Global.Path.data, "memory")
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        store ??= new Store(path.join(dir, "silvercode.sqlite"))
      }
      return await run(store)
    },
    catch: (error) => new Error(error instanceof Error ? error.message : "Memory database operation failed"),
  })
}

export function projectKey(project: string, directory: string) {
  return project === ProjectV2.ID.global ? `dir:${path.resolve(directory)}` : `git:${project}`
}

export function userText(
  parts: ReadonlyArray<{ type: string; text?: string; synthetic?: boolean; ignored?: boolean }>,
) {
  return parts
    .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored && part.text ? [part.text] : []))
    .join("\n")
}

export function needsWork(text: string) {
  return /^(?:lgtm|jackpot|ficou |this |no[,.]|não[,.]|nao[,.]|actually\b|na verdade\b|corre[cç][aã]o\b|correction\b)|\b(?:tabs|abas)\b/iu.test(
    text.trim(),
  )
}

export function priorWork(messages: readonly SessionV1.WithParts[]) {
  const answer = messages.findLast(
    (item) =>
      item.info.role === "assistant" &&
      item.info.finish &&
      !item.info.error &&
      !item.info.summary &&
      !["tool-calls", "unknown", "content-filter"].includes(item.info.finish) &&
      item.parts.some((part) => part.type === "text" && part.text.trim()),
  )
  if (!answer || answer.info.role !== "assistant" || !answer.info.parentID) return undefined
  const parentID = answer.info.parentID
  const request = messages.findLast((item) => item.info.role === "user" && item.info.id === parentID)
  if (!request || request.parts.some((part) => part.type === "compaction")) return undefined
  const text = userText(request.parts)
  if (
    !text ||
    messages.findLast((item) => item.info.role === "user" && userText(item.parts))?.info.id !== request.info.id
  )
    return undefined
  const related = messages.filter((item) => item.info.role === "assistant" && item.info.parentID === parentID)
  const tools = related.flatMap((item) =>
    item.parts.flatMap((part) =>
      part.type === "tool" &&
      part.state.status === "completed" &&
      /^[a-z_]{1,30}$/u.test(part.tool) &&
      !part.tool.startsWith("memory_")
        ? [part.tool]
        : [],
    ),
  )
  const checks = related.flatMap(toolNotes)
  const artifact = related
    .flatMap((item) =>
      item.parts.flatMap((part) => {
        if (part.type !== "tool" || part.state.status !== "completed" || !["write", "edit"].includes(part.tool))
          return []
        const file = part.state.input.filePath
        const label = typeof file === "string" ? compact(path.basename(file), 55) : undefined
        return label ? [label] : []
      }),
    )
    .at(-1)
  return {
    artifact,
    request: text,
    tools: [...new Set(tools)],
    tests: checks.at(-1)?.content.includes(" passed.")
      ? ("passed" as const)
      : checks.length
        ? ("failed" as const)
        : undefined,
  }
}

export function toolNotes(message: SessionV1.WithParts) {
  return message.parts
    .flatMap((part) => {
      if (
        part.type !== "tool" ||
        (part.tool !== ShellID.ToolID && part.tool !== "bash") ||
        part.state.status !== "completed"
      )
        return []
      const command = part.state.input.command
      const exit = part.state.metadata.exit
      if (
        typeof command !== "string" ||
        typeof exit !== "number" ||
        !/^(?:(?:bun|npm|pnpm|yarn) (?:run )?test|(?:python(?:3)? -m )?pytest|cargo test|go test)(?: [a-zA-Z0-9_./-]+)*$/u.test(
          command,
        )
      )
        return []
      const note = technical({
        suite: command,
        outcome: exit === 0 ? "passed" : "failed",
        source: { session: message.info.sessionID, message: message.info.id, event: part.id },
      })
      return note ? [note] : []
    })
    .slice(0, 4)
}

export function finalizationNote(message: SessionV1.WithParts, task: string): Note | undefined {
  const part = message.parts.findLast(
    (entry) => entry.type === "tool" && entry.tool === "finish" && entry.state.status === "completed",
  )
  if (!task || part?.type !== "tool" || part.state.status !== "completed") return undefined
  const reason = part.state.input.reason
  const result = part.state.input.result
  if (typeof result !== "string" || !["success", "failure", "subagent_wait", "waiting_for_subagent"].includes(reason))
    return undefined
  const text = compact(result, 210)
  if (!text) return undefined
  return {
    scope: "project",
    category: "episodic",
    topic: `finish ${words(task).slice(0, 8).join(" ").slice(0, 85)}`,
    content: `Agent-declared result (${reason}, not independently verified): ${text}`,
    source: { session: message.info.sessionID, message: message.info.id, signal: "agent", event: part.id },
  }
}

export * as MemoryRuntime from "./runtime"
