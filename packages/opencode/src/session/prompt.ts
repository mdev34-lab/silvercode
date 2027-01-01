import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionRevert } from "./revert"
import { Session, readAgentEffort } from "./session"
import { Agent } from "../agent/agent"
import { isReviewAgent } from "../agent/review-agents"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { ToolCatalog } from "@/tool/catalog"
import { TuiEvent } from "@/server/tui-event"
import { MemoryRuntime } from "@/memory/runtime"
import { feedback as memoryFeedback } from "@/memory/learning"
import { RecallDrain } from "@/memory/recall"
import { search as searchMemory } from "@/memory/semantic"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"

// User `!` shell commands: live output is flushed as a bounded tail preview at
// a bounded rate; after the process exits, streaming stops once the output has
// been quiet for this window (a detached descendant can hold stdio open).
const BANG_STREAM_PREVIEW_BYTES = 64 * 1024
const BANG_STREAM_FLUSH_MS = 100
const BANG_STREAM_QUIET = "500 millis"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { PASTE_INLINE_MAX_BYTES, pastePreview, writePasteFile } from "./paste-file"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { isRecord } from "@/util/record"
import { LLM } from "./llm"
import { RepetitionGuard } from "./llm/repetition-guard"
import {
  COMPACTION_CONTINUATION,
  FINISH_CONTINUATION,
  compactionContinuationPromptID,
  continuationPromptID,
  executionOrder,
  finishContinuationPromptID,
  lineageResolver,
  turnLineage,
  REPETITION_RECOVERY,
  repetitionRecoveryPromptID,
} from "./subagent-result"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, DateTime, Effect, Exit, Fiber, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { NotFoundError } from "@/storage/storage"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { FinishTool, readTermination } from "@/tool/finish"
import PROMPT_REVIEW_LOOP from "./prompt/review-loop.txt"
import { declaresFileWrites } from "@opencode-ai/core/review-loop"
import { conversationalFinish, canEndWithText } from "./finish-policy"
import SESSION_CONTINUITY from "./prompt/session-continuity.txt"

// The todo scope contract is always sent. The Review Loop policy and non-fast
// effort blocks wait until the session has written files; fast work guidance is
// included on the first non-review, non-Think request. `finish` remains the
// enforcement checkpoint.
const REVIEW_LOOP_SPLIT = PROMPT_REVIEW_LOOP.indexOf("## Review Loop")
const PROMPT_SCOPE_CONTRACT = PROMPT_REVIEW_LOOP.slice(0, REVIEW_LOOP_SPLIT).trimEnd()
const PROMPT_REVIEW_POLICY = PROMPT_REVIEW_LOOP.slice(REVIEW_LOOP_SPLIT)
import FINISH_NUDGE from "./prompt/finish-nudge.txt"
import { AgentEffort } from "@opencode-ai/schema/agent-effort"
import REVIEW_STAGNATION_NUDGE from "./prompt/review-stagnation-nudge.txt"
import { ReviewStagnation } from "./review-stagnation"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { ContextReduction } from "./context-reduction"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { eq } from "drizzle-orm"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { LLMEvent } from "@opencode-ai/llm"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AttachmentStore } from "@opencode-ai/core/attachment-store"
import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { WorkspaceRef } from "@/effect/instance-ref"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
// Agent step limits are optional; cap finish-tool recovery separately so a
// model that ignores every nudge cannot keep one prompt alive forever. The
// counter is per runLoop invocation and is not persisted across re-prompts.
const MAX_FINISH_NUDGES = 3

// Issue #738: after the repetition guard trips a generation, the run loop
// injects one synthetic recovery user message and lets the model try again
// with the guard still armed. Budget 1 means at most two guarded generations
// per prompt lineage, and the guard's own abort is the deterministic backstop.
//
// The budget is derived from the persisted continuation lineage rather than a
// runLoop-local counter. A queued prompt joins the active run, and when that run
// ends its caller re-enters through a fresh runLoop: a local counter starts over
// there and hands the same prompt a second recovery (a third request and another
// trip away from the original prompt). Counting the recovery messages anchored
// to the same prompt keeps the budget run-wide, and still gives a genuinely new
// user prompt its own turn.
const REPETITION_RECOVERY_MAX = 1

// A user message whose submission expects the runner to answer it. `noReply` is
// persisted with the message, so a silent injection (the background-task marker
// or any other no-reply note) stays distinguishable from input that is owed an
// answer even after the call that stored it has returned. Synthetic parts are
// deliberately not a signal: a caller may submit synthetic content and still be
// waiting, and a silent marker may be plain text.
const expectsReply = (message: SessionV1.WithParts) => message.info.role === "user" && message.info.noReply !== true

// User input that starts a prompt, as opposed to the runner's own synthetic
// continuation of one. A newer real input supersedes an in-flight prompt and
// must get its own turn; a continuation (a repetition recovery, or the finish
// nudge that keeps a turn alive) never supersedes anything and never counts as
// input a caller submitted.
const isCompactionTask = (message: SessionV1.WithParts) =>
  message.info.role === "user" && message.parts.some((part) => part.type === "compaction")

const isBackgroundCompletion = (message: SessionV1.WithParts) =>
  message.info.role === "user" &&
  message.parts.length > 0 &&
  message.parts.every(
    (part) => part.type === "text" && part.synthetic === true && part.text.trimStart().startsWith("<task "),
  )

const isRealUserInput = (message: SessionV1.WithParts) =>
  expectsReply(message) && continuationPromptID(message) === undefined && !isCompactionTask(message)

// Whether any assistant already produced a generation for this user message.
// This is intentionally weaker than `settledAnswer`: a tool-calls step is still
// owned by the prompt, but it is not an answer a caller may settle on.
const answered = (messages: readonly SessionV1.WithParts[], userID: string) =>
  messages.some((message) => message.info.role === "assistant" && message.info.parentID === userID)

// A failed wait-for-subagent finish is not real tool work only when it is the
// whole declined-wait checkpoint; mixed or unrelated tool calls keep pinning.
// The refusal is identified by its exact FinishTool message, not by a substring
// that an unrelated error could contain.
const declinedWaitRefusal =
  "Cannot wait: no running background subagents found for this session. " +
  "Wait only for a task you launched that is still running — a subagent whose run " +
  "already ended will not report again. " +
  'If your work is complete, call finish with reason: "success".'
const isDeclinedWaitForSubagent = (part: SessionV1.ToolPart) =>
  part.tool === FinishTool.id &&
  !part.metadata?.providerExecuted &&
  part.state.status === "error" &&
  typeof part.state.error === "string" &&
  part.state.error === declinedWaitRefusal &&
  part.state.input.reason === "waiting_for_subagent"

const hasToolWork = (message: SessionV1.WithParts) =>
  message.info.role === "assistant" &&
  ((message.info.finish === "tool-calls" &&
    !(
      message.parts.some((part) => part.type === "tool") &&
      message.parts.filter((part): part is SessionV1.ToolPart => part.type === "tool").every(isDeclinedWaitForSubagent)
    )) ||
    message.parts.some(
      (part) =>
        part.type === "tool" &&
        !part.metadata?.providerExecuted &&
        (part.state.status === "pending" || part.state.status === "running"),
    ) ||
    (message.info.finish !== undefined &&
      !["tool-calls", "unknown"].includes(message.info.finish) &&
      message.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted)))

const settledAnswer = (message: SessionV1.WithParts) =>
  message.info.role === "assistant" &&
  (message.info.error !== undefined ||
    message.parts.some(
      (part) => part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
    ) ||
    (message.info.finish !== undefined &&
      !["tool-calls", "unknown"].includes(message.info.finish) &&
      !hasToolWork(message)))

const pendingToolWork = (
  messages: readonly SessionV1.WithParts[],
  userID: string,
  lineage: (userID: string) => string = lineageResolver(messages),
) => {
  // Only the execution's latest generation can still owe a tool follow-up.
  // An older tool-calls step whose tools already ran and whose nudge was
  // answered must not pin the root forever.
  const latest = messages.findLast(
    (message) =>
      message.info.role === "assistant" &&
      message.info.parentID !== undefined &&
      lineage(message.info.parentID) === userID,
  )
  return latest !== undefined && !settledAnswer(latest) && hasToolWork(latest)
}

// The message this generation belongs to (issue #738, #410). Choosing it from
// the whole transcript - instead of always taking the newest message by
// creation time - is what keeps an answer with the caller that is owed it:
//
// 0. A continuation this run injected itself (the finish nudge) and is still
//    owed an answer outranks every other turn. It belongs to the generation in
//    progress, not to a new one: the run is mid-turn, and re-deriving the turn
//    from the stored transcript must not spend a nudge without asking the
//    model. See the in-flight note in runLoop.
// 1. A repetition continuation the runner already injected and has not answered
//    is the oldest unfinished generation. A prompt stored after it must not
//    consume its instruction or leave it dangling.
// 2. Otherwise the newest prompt whose caller is still waiting comes next. The
//    waiting set is live runtime state (a persisted message whose caller
//    already settled, e.g. after a cancellation, must not spend another
//    request). Taking an answered newer message as "the turn" would make the
//    run look finished while an older caller waits, and a creation/insertion
//    race can produce exactly that shape.
// 3. A message persisted after the latest assistant is a new generation point:
//    this is how an explicit loop() consumes a no-reply injection, and it is
//    also the only shape in which a silent marker owns a turn.
// 4. Otherwise the turn that produced the latest assistant keeps the next
//    generation, so its tool results and finish nudge stay with it. A stored
//    continuation that is already answered must not pull a finished turn into
//    another request.
// 5. A transcript with no assistant falls back to the newest replyable message,
//    or the newest message when every prompt was a silent marker.

// Live callers of one session: the user messages that a prompt()/loop() call is
// still waiting to have answered. Persistence alone cannot prove that someone
// is waiting - a cancelled caller has already settled while its message stays
// unanswered - so the run targets a waiting message by this runtime state and
// never spends a request on a prompt nobody owns.
type Callers = { readonly pending: Map<SessionID, Map<string, number>> }

const waiters = (callers: Callers, sessionID: SessionID): ReadonlySet<string> =>
  new Set(callers.pending.get(sessionID)?.keys() ?? [])

const callerWaiting = (callers: Callers, sessionID: SessionID, messageID: string) => {
  const session = callers.pending.get(sessionID) ?? new Map<string, number>()
  callers.pending.set(sessionID, session)
  session.set(messageID, (session.get(messageID) ?? 0) + 1)
}

const callerSettled = (callers: Callers, sessionID: SessionID, messageID: string) => {
  const session = callers.pending.get(sessionID)
  if (!session) return
  const count = session.get(messageID) ?? 0
  if (count > 1) session.set(messageID, count - 1)
  else session.delete(messageID)
  if (session.size === 0) callers.pending.delete(sessionID)
}

type UserMessage = SessionV1.WithParts & { info: SessionV1.User }

const generationTarget = (
  messages: readonly SessionV1.WithParts[],
  waiting: ReadonlySet<string>,
  continuation?: string,
  retained: ReadonlySet<string> = new Set(),
): UserMessage | undefined => {
  const users = messages.filter((message): message is UserMessage => message.info.role === "user")
  const lineage = lineageResolver(messages)
  const inFlight =
    continuation === undefined ? undefined : users.findLast((message) => message.info.id === continuation)
  if (inFlight) return inFlight
  // Compaction is runner-owned work for the current execution. It must remain
  // visible even when a finished nudge or tool step would otherwise keep the
  // older prompt selected.
  // A compaction task only continues work that is still owed. When the turn it
  // belongs to already completed (its finish call ran), the task is dead
  // weight: selecting it makes the run re-derive that finished turn, exit on
  // the completed finish, and leave a newer waiting prompt unanswered - which
  // the caller then surfaces as "the session made no progress". A waiting
  // prompt owns the next generation in that case.
  const compactionTask = users.findLast((message) => {
    if (!isCompactionTask(message) || answered(messages, message.info.id)) return false
    const owner = compactionPromptID(messages, message.info.id) ?? lineage(message.info.id)
    const finished = messages.some(
      (candidate) =>
        candidate.info.role === "assistant" &&
        candidate.info.parentID !== undefined &&
        lineage(candidate.info.parentID) === owner &&
        candidate.parts.some(
          (part) => part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
        ),
    )
    return !finished
  })
  if (compactionTask) return compactionTask
  // A retained queued input must not displace the interrupted execution while
  // its caller is still waiting for the replay to settle. The agent's finish
  // policy below decides whether a plain stop is terminal or needs a nudge.
  const replay = users.findLast((message) => {
    const root = compactionContinuationPromptID(message)
    if (root === undefined || !waiting.has(root)) return false
    const own = messages.filter(
      (candidate) =>
        candidate.info.role === "assistant" &&
        candidate.info.summary !== true &&
        candidate.info.parentID !== undefined &&
        lineage(candidate.info.parentID) === root,
    )
    const latest = own.at(-1)
    return (
      latest?.info.role !== "assistant" ||
      (latest.info.error === undefined &&
        !latest.parts.some(
          (part) => part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
        ))
    )
  })
  if (replay) return replay
  // A tool step is not an answer. Keep the execution that still owns tool work
  // ahead of a newer queued prompt or background completion.
  const working = users.find((message) => {
    if (!waiting.has(message.info.id) || !expectsReply(message) || !pendingToolWork(messages, message.info.id, lineage))
      return false
    const at = messages.findIndex((candidate) => candidate.info.id === message.info.id)
    // A real caller may supersede a tool step; a runner background completion
    // may not. It waits for the parent tool follow-up and its own turn.
    return !messages.slice(at + 1).some((candidate) => isRealUserInput(candidate) && !isBackgroundCompletion(candidate))
  })
  if (working) return working
  const owed = users.find((message) => {
    if (continuationPromptID(message) === undefined || answered(messages, message.info.id)) return false
    const root = lineage(message.info.id)
    const rootAt = messages.findIndex((candidate) => candidate.info.id === root)
    const ownAt = messages.findIndex((candidate) => candidate.info.id === message.info.id)
    // Compaction may compact the root itself out of the model view. The
    // continuation still declares that root and remains owed.
    return rootAt < 0 || !messages.slice(rootAt + 1, ownAt).some(isRealUserInput)
  })
  if (owed) return owed
  const retainedPending = users.find(
    (message) =>
      retained.has(message.info.id) &&
      waiting.has(message.info.id) &&
      expectsReply(message) &&
      !answered(messages, message.info.id),
  )
  if (retainedPending) return retainedPending
  const pending = users.findLast(
    (message) => waiting.has(message.info.id) && expectsReply(message) && !answered(messages, message.info.id),
  )
  if (pending) return pending
  const latestAssistantAt = messages.findLastIndex((message) => message.info.role === "assistant")
  const latestAssistantMessage = messages.findLast((message) => message.info.role === "assistant")
  const completedFinish = latestAssistantMessage?.parts.some(
    (part) => part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
  )
  const next = users.findLast(
    (message) =>
      (expectsReply(message) || (waiting.size === 0 && !completedFinish)) &&
      messages.findLastIndex((candidate) => candidate.info.id === message.info.id) > latestAssistantAt,
  )
  if (next) return next
  // Compaction reorders the model view; when a summary is present the owner
  // of the next generation is the latest assistant by creation time. Otherwise
  // stored array order preserves a clock-rollback nudge answer.
  const hasSummary = messages.some((message) => message.info.role === "assistant" && message.info.summary === true)
  const latestAssistant = hasSummary
    ? MessageV2.latest([...messages]).assistant
    : messages.findLast((message) => message.info.role === "assistant")?.info
  const ownerID = latestAssistant?.role === "assistant" ? latestAssistant.parentID : undefined
  const owner = ownerID === undefined ? undefined : users.findLast((message) => message.info.id === ownerID)
  return owner ?? users.findLast(expectsReply) ?? users.at(-1)
}

// The transcript a generation for `target` may see. A prompt that overtook an
// older unanswered one (or a recovery instruction a newer prompt arrived
// behind) is answered against the history as of that message: later prompts
// belong to their own callers and must not be answered, or quoted, as this one.
// A continuation of an already answered prompt keeps the full transcript.
const generationView = (
  messages: SessionV1.WithParts[],
  target: UserMessage,
  continuation?: string,
): SessionV1.WithParts[] => {
  if (!expectsReply(target) && continuationPromptID(target) === undefined) return messages
  // The continuation this run injected continues the generation in progress, so
  // it keeps the transcript even before an assistant answers it: a stored order
  // that places the nudge early must not hide the answer it is nudging.
  if (continuation !== undefined && target.info.id === continuation) return messages
  if (answered(messages, target.info.id)) return messages
  const index = messages.findLastIndex((message) => message.info.id === target.info.id)
  if (index < 0) return messages
  // Silent annotations after the target still belong to this execution until a
  // real caller boundary. They are context, not a new turn.
  const tail: SessionV1.WithParts[] = []
  for (const message of messages.slice(index + 1)) {
    if (isRealUserInput(message)) break
    if (message.info.role === "user" && message.info.noReply === true) tail.push(message)
  }
  return [...messages.slice(0, index + 1), ...tail]
}

// The answer this prompt already owns, whether it is the recovery or the finish
// continuation that carried it, or the terminal guard error that ended it.
// Callers settle on this instead of re-entering the loop and generating for a
// spent lineage again.
const compactionPromptID = (messages: readonly SessionV1.WithParts[], taskID: string) => {
  const at = messages.findIndex((message) => message.info.id === taskID)
  const prior = at < 0 ? [] : messages.slice(0, at)
  const priorAssistant = prior.findLast((message) => message.info.role === "assistant" && message.info.summary !== true)
  const priorUser = prior.findLast(isRealUserInput)
  const lineage = lineageResolver(messages)
  return priorAssistant?.info.role === "assistant" && priorAssistant.info.parentID
    ? lineage(priorAssistant.info.parentID)
    : priorUser?.info.id
}

const promptAnswer = (messages: readonly SessionV1.WithParts[], promptID: string) => {
  const lineage = lineageResolver(messages)
  const answers = messages.filter(
    (message) =>
      message.info.role === "assistant" &&
      message.info.parentID !== undefined &&
      lineage(message.info.parentID) === promptID,
  )
  return (
    answers.findLast((message) =>
      message.parts.some(
        (part) => part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
      ),
    ) ?? answers.findLast(settledAnswer)
  )
}

const repetitionRecoveries = (messages: readonly SessionV1.WithParts[], promptID: string) => {
  const lineage = lineageResolver(messages)
  return messages.filter(
    (message) => repetitionRecoveryPromptID(message) !== undefined && lineage(message.info.id) === promptID,
  ).length
}

// Extracts the repeated-fragment detail from a repetition-guard error message,
// e.g. "the model streamed the same 96-character fragment 3 times in a row ...".
// Falls back to the whole message if the expected prefix is absent.
function repetitionGuardDetail(error: SessionV1.Assistant["error"] | undefined): string {
  const message =
    error !== undefined && isRecord(error.data) && typeof error.data.message === "string"
      ? error.data.message
      : undefined
  if (typeof message !== "string") return ""
  const prefix = `${RepetitionGuard.REPETITION_MESSAGE}: `
  return message.startsWith(prefix) ? message.slice(prefix.length) : message
}

// Synthetic user message injected after a guard trip. It claims only what is
// known: the stream was aborted at the cutoff and everything persisted before
// it stands. It never says "nothing happened" - tool calls earlier in the
// aborted generation may have executed - and it never claims the repeated
// fragment was discarded, because the copies streamed before the abort are
// already in the transcript.
function repetitionRecoveryMessage(detail: string): string {
  return [
    `The previous assistant response was cut off by the repetition guard: ${detail}`,
    "",
    "The text streamed before the cutoff is preserved in the transcript, including the earlier copies of that fragment; only output past the cutoff is missing.",
    "Do not repeat that fragment again. Proceed with the task: emit the pending tool call, or continue with different, shorter output.",
  ].join("\n")
}

const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

// The resolved two-switch process instructions (effort → review passes and
// validation gate) composed into ordinary requests. Fast work guidance is
// surfaced before writes; other process prompts keep their existing write gate.
const EFFORT_PROCESS: Record<AgentEffort.Level, string> = {
  fast: [
    "## Agent effort: fast (review passes: off, validation gate: minimal)",
    "Start straightforward implementation from the user's first request.",
    "Skip separate planning or delegation unless either materially helps.",
    "No independent clean Review is required at fast, but honor explicit user review requests.",
    "Match validation to the change; fast does not imply broad tests, typecheck, or parity runs.",
    "Minimal evidence is one applicable syntax or smoke check that passed.",
    "Mark both not-applicable only when neither fits.",
    "Disclose failed and not-run checks, and do not skip verification the change needs.",
    "The result is unreviewed unless a review actually happened; finish never upgrades it to approved.",
  ].join("\n\n"),
  medium: [
    "## Agent effort: medium (review passes: at most 2, validation gate: standard)",
    'For work that changes files, an independent synchronous review is expected before finish (without one, finish delivers the result labelled UNREVIEWED, never approved) (`subagent_type: "review"`, `background: false`) when a reviewer can run. Only blocking findings (Critical/Important, or a Needs-fixes report with no findings) or work landed after the last review need another pass, bounded by two; minor findings are logged. After the budget, finish delivers with an honest exhausted/findings-open status. A Review with blocking findings holds finish back until fixed. Declare standard validation evidence (relevant tests) on finish.',
  ].join("\n\n"),
  thorough: [
    "## Agent effort: thorough (review passes: until clean, validation gate: full)",
    "A clean, current independent review is required for approval: fix every known finding, including minor findings, then obtain a fresh clean review; any write after an approval needs a fresh pass. No pass cap. An Approved report with open minor findings does not permit successful finish. A missing or stale review with no known findings still delivers labelled UNREVIEWED, never approved. Declare full validation evidence (tests, typecheck, parity as applicable) on finish.",
  ].join("\n\n"),
}

/** Wall-clock bound for a custom command's `!` template block. */
const SHELL_BLOCK_TIMEOUT_MS = 60_000

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancelForeground: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancelBackground: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const catalog = yield* ToolCatalog.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const callers = yield* InstanceState.make(
      Effect.fnUntraced(function* () {
        return { pending: new Map<SessionID, Map<string, number>>() } satisfies Callers
      }),
    )
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const locations = yield* LocationServiceMap.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const { db } = database
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
      } satisfies TaskPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* state.cancel(sessionID)
    })

    const cancelForeground = Effect.fn("SessionPrompt.cancelForeground")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel foreground", { "session.id": sessionID })
      yield* state.cancelForeground(sessionID)
    })

    const cancelBackground = Effect.fn("SessionPrompt.cancelBackground")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel background", { "session.id": sessionID })
      yield* state.cancelBackground(sessionID)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              // Keep the UI responsive under heavy commands; see the shell tool.
              try {
                os.setPriority(handle.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
              } catch {}
              let bytes = 0
              let preview = ""
              let lastFlush = 0
              const collect = yield* Effect.forkScoped(
                Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                  Effect.gen(function* () {
                    bytes += chunk.length
                    output += chunk
                    preview = (preview + chunk).slice(-BANG_STREAM_PREVIEW_BYTES)
                    // Re-persisting and re-emitting the whole output per chunk is
                    // O(n^2) on verbose commands; flush a bounded preview at a
                    // bounded rate instead. The final update keeps everything.
                    const now = Date.now()
                    if (part.state.status === "running" && now - lastFlush >= BANG_STREAM_FLUSH_MS) {
                      lastFlush = now
                      part.state.metadata = { output: preview }
                      yield* sessions.updatePart(part)
                    }
                  }),
                ),
              )
              // Do not wait for stdio EOF: a detached descendant can hold the
              // inherited pipes open forever. Wait for the process to exit,
              // then stop once the output has been quiet for a short window.
              // A signal death fails `exitCode` by design; the command still ran.
              yield* handle.exitCode.pipe(Effect.catch(() => Effect.succeed(null)))
              const settle = Effect.gen(function* () {
                let seen = bytes
                while (true) {
                  yield* Effect.sleep(BANG_STREAM_QUIET)
                  if (bytes === seen) return
                  seen = bytes
                }
              })
              yield* Effect.raceAll([Fiber.join(collect).pipe(Effect.ignore), settle])
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    // Per-turn configuration snapshot, sampled when the turn starts (changes
    // that land after this read apply to the following turn). Authority: the
    // session row stores the latest (agent, model, variant) selection
    // recorded for the session — written when a prompt arrives or a client
    // patches it mid-task. A turn consumes that selection only when it runs
    // the same agent it was recorded for; otherwise the user message that
    // started the task remains the configuration source.
    const turnSelection = Effect.fnUntraced(function* (sessionID: SessionID, lastUser: SessionV1.User) {
      const current = yield* db
        .select({ agent: SessionTable.agent, model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!current?.model || !current.agent || current.agent !== lastUser.agent) return lastUser.model
      return {
        providerID: ProviderV2.ID.make(current.model.providerID),
        modelID: ModelV2.ID.make(current.model.id),
        variant: current.model.variant && current.model.variant !== "default" ? current.model.variant : undefined,
      }
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
        // Persist the caller's intent, not just its shape: a no-reply injection
        // has no turn to own, and a later run must be able to tell it apart from
        // a synthetic prompt whose caller is still waiting.
        noReply: input.noReply === true ? true : undefined,
      }

      const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (
        current.agent !== info.agent ||
        current.model?.providerID !== info.model.providerID ||
        current.model?.id !== info.model.modelID ||
        (current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant
      ) {
        yield* sessions.setAgentModel({
          sessionID: input.sessionID,
          agent: info.agent,
          model: {
            id: info.model.modelID,
            providerID: info.model.providerID,
            variant: info.model.variant ?? "default",
          },
          time: info.time.created,
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                const content = decodeDataUrl(part.url)
                const inline = (text: string) => [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text" as const,
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text" as const,
                    synthetic: true,
                    text,
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
                if (Buffer.byteLength(content, "utf8") <= PASTE_INLINE_MAX_BYTES) {
                  return inline(content)
                }
                // Large paste ("Paste to File"): keep the full content in the
                // managed paste file and inline a bounded preview so the
                // payload does not flood the model context.
                const file = yield* writePasteFile(fsys, input.sessionID, ulid(), content)
                if (!file) return inline(content)
                const bytes = Buffer.byteLength(content, "utf8")
                const lines = content.split("\n").length
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text" as const,
                    synthetic: true,
                    text: `[Large pasted text file: ${part.filename ?? "paste.txt"} (${lines} lines, ${bytes} bytes) was saved to ${file}. The text below is a truncated preview; read the file for the full content.]`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text" as const,
                    synthetic: true,
                    text: pastePreview(content, file),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        if (part.type === "text" && part.metadata) {
          // Lineage metadata is runner-owned. Strip caller-supplied reservations
          // before plugins or persistence can turn ordinary input into a retry.
          const {
            [FINISH_CONTINUATION]: _finish,
            [REPETITION_RECOVERY]: _recovery,
            [COMPACTION_CONTINUATION]: _compaction,
            ...metadata
          } = part.metadata
          return [{ ...part, metadata, messageID: info.id, sessionID: input.sessionID }]
        }
        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const attachmentParts = parts.filter((part): part is SessionV1.FilePart => part.type === "file")
      if (attachmentParts.length > 0) {
        const ctx = yield* InstanceState.context
        const workspaceID = yield* WorkspaceRef
        const ref = Location.Ref.make({ directory: AbsolutePath.make(ctx.directory), workspaceID })
        yield* AttachmentStore.Service.use((store) =>
          Effect.forEach(
            attachmentParts,
            (part) =>
              store.materialize({
                sessionID: SessionSchema.ID.make(input.sessionID),
                agent: AgentV2.ID.make(info.agent),
                attachment: {
                  id: part.id,
                  uri: part.url,
                  name: part.filename,
                },
              }),
            { concurrency: "unbounded", discard: true },
          ),
        ).pipe(Effect.provide(locations.get(ref)))
      }

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)

      return { info, parts }
    }, Effect.scoped)

    const memoryWriteFailed = (message: string) =>
      Effect.gen(function* () {
        yield* Effect.logWarning(message)
        yield* events.publish(TuiEvent.ToastShow, { variant: "warning", message, duration: 5000 }).pipe(Effect.ignore)
      })

    const promptWithEpoch = Effect.fn("SessionPrompt.prompt")(function* (input: PromptInput, initialEpoch?: number) {
      // A prompt submitted right after ESC can race with the abort's epoch bump.
      // If a cancel is still settling, wait for it before capturing the epoch so
      // the new prompt is not poisoned by the previous run's cancellation and
      // instead starts a clean run. Prompts already in-flight before the cancel
      // keep their original epoch and are correctly treated as cancelled.
      if (initialEpoch === undefined) yield* state.awaitCancel(input.sessionID)
      const epoch = initialEpoch ?? (yield* state.cancelEpoch(input.sessionID))
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      yield* revert.cleanup(session)
      const memoryText =
        MemoryRuntime.enabled() && initialEpoch === undefined && !session.parentID && input.noReply !== true
          ? MemoryRuntime.userText(input.parts)
          : ""
      const memoryWork =
        memoryText && MemoryRuntime.needsWork(memoryText)
          ? yield* sessions.messages({ sessionID: input.sessionID, limit: 24 }).pipe(
              Effect.map(MemoryRuntime.priorWork),
              Effect.catch(() => Effect.succeed(undefined)),
            )
          : undefined
      const message = yield* createUserMessage(input)
      if (memoryText) {
        const note = memoryFeedback({
          text: memoryText,
          work: memoryWork,
          source: { session: session.id, message: message.info.id },
        })
        if (note) {
          const key = MemoryRuntime.projectKey(session.projectID, session.directory)
          yield* MemoryRuntime.access((store) => store.save(key, note)).pipe(
            Effect.catch(() =>
              memoryWriteFailed("Silvercode could not save the memory. The current task will continue."),
            ),
          )
        }
      }
      yield* sessions.touch(input.sessionID)

      const permissions: PermissionV1.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (input.noReply === true) return message
      return yield* loopWithEpoch({ sessionID: input.sessionID, messageID: message.info.id }, epoch)
    })

    const prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error> = (input) =>
      promptWithEpoch(input)

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const terminalResult = Effect.fnUntraced(function* (
      input: LoopInput,
      error: NonNullable<SessionV1.Assistant["error"]>,
      requirePrompt = false,
    ) {
      const messageID = input.messageID
      if (!messageID) {
        if (requirePrompt) throw new Error("Cannot settle an unanswered prompt without its message ID")
        return yield* lastAssistant(input.sessionID)
      }
      const existing = yield* sessions
        .findMessage(
          input.sessionID,
          (m) => m.info.role === "assistant" && m.info.parentID === messageID && settledAnswer(m),
        )
        .pipe(Effect.orDie)
      if (Option.isSome(existing)) return existing.value
      const user = yield* sessions.findMessage(input.sessionID, (m) => m.info.id === messageID).pipe(Effect.orDie)
      if (Option.isNone(user) || user.value.info.role !== "user") {
        if (requirePrompt) throw new Error(`Cannot settle missing user prompt ${messageID}`)
        return yield* lastAssistant(input.sessionID)
      }

      const ctx = yield* InstanceState.context
      const now = Date.now()
      const info: SessionV1.Assistant = {
        id: MessageID.ascending(),
        parentID: messageID,
        role: "assistant",
        mode: user.value.info.agent,
        agent: user.value.info.agent,
        variant: user.value.info.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: user.value.info.model.modelID,
        providerID: user.value.info.model.providerID,
        time: { created: now, completed: now },
        sessionID: input.sessionID,
        error,
      }
      yield* sessions.updateMessage(info)
      return { info, parts: [] }
    })

    const abortedResult = (input: LoopInput) =>
      terminalResult(input, new SessionV1.AbortedError({ message: "Aborted" }).toObject())

    const cancelledCallerResult = Effect.fnUntraced(function* (input: LoopInput, result?: SessionV1.WithParts) {
      if (!input.messageID) return result ?? (yield* abortedResult(input))
      if (result?.info.role === "assistant" && result.info.parentID && settledAnswer(result)) {
        const stored = yield* sessions
          .messages({ sessionID: input.sessionID })
          .pipe(Effect.catch(() => Effect.succeed(null)))
        if (
          stored &&
          turnLineage(executionOrder(stored), result.info.parentID) ===
            turnLineage(executionOrder(stored), input.messageID)
        )
          return result
      }
      return yield* abortedResult(input)
    })

    // Hard backstop for a review that ignored the recovery nudge (issue #176).
    // It runs the same `finish` tool the model would have called, so the report
    // envelope check and the review/finish gate apply unchanged, and persists
    // the outcome as a finish part on the generation being completed — exactly
    // what a successful model finish leaves behind, which is what the loop's
    // finish detection and the review delivery contract downstream read.
    // `result` is handed over already parsed and rendered by ReviewReport; this
    // path adds no report validation of its own.
    const completeStagnatedReview = Effect.fn("SessionPrompt.completeStagnatedReview")(function* (input: {
      sessionID: SessionID
      agent: string
      messageID: MessageID
      messages: SessionV1.WithParts[]
      result: string
    }) {
      // The same initialized `finish` definition the model is offered: the
      // registry always exposes it, independent of provider and model.
      const def = (yield* registry.all()).find((item) => item.id === FinishTool.id)
      if (!def) {
        yield* Effect.logWarning("review stagnation backstop found no finish tool", { "session.id": input.sessionID })
        return false
      }
      const start = Date.now()
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: input.messageID,
        sessionID: input.sessionID,
        type: "tool",
        tool: FinishTool.id,
        callID: PartID.ascending(),
        state: { status: "running", input: { reason: "success", result: input.result }, time: { start } },
      } satisfies SessionV1.ToolPart)
      const outcome = yield* def
        .execute({ reason: "success", result: input.result }, {
          sessionID: input.sessionID,
          messageID: input.messageID,
          agent: input.agent,
          abort: new AbortController().signal,
          messages: input.messages,
          metadata: () => Effect.void,
          ask: () => Effect.void,
        } satisfies Tool.Context)
        .pipe(
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catchTag("LLM.ToolFailure", (error) => Effect.succeed({ ok: false as const, error })),
        )
      if (!outcome.ok) {
        // The gate refused this completion, so the review does not complete.
        // The attempt is recorded as an errored finish part so the transcript
        // shows why, and the caller ends the run instead of nudging again.
        yield* Effect.logWarning("review stagnation backstop declined by the finish gate", {
          "session.id": input.sessionID,
          messageID: input.messageID,
          reason: outcome.error.message,
        })
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            input: { reason: "success", result: input.result },
            error: outcome.error.message,
            time: { start, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
        return false
      }
      yield* sessions.updatePart({
        ...part,
        state: {
          status: "completed",
          input: { reason: "success", result: input.result },
          output: outcome.value.output,
          title: outcome.value.title,
          metadata: outcome.value.metadata,
          time: { start, end: Date.now() },
        },
      } satisfies SessionV1.ToolPart)
      return true
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        let structured: unknown
        const memorizedTasks = new Map<string, string>()
        const memoryRecall = new RecallDrain()
        // Durable markers supply prompt-scoped budgets and re-entry state. The
        // local overlay only bridges a write that the next history read has not
        // observed yet; executionOrder resolves persisted clock rollback.
        const local = new Map<MessageID, SessionV1.WithParts>()
        const unobserved = new Set<MessageID>()
        const pending = new Map<
          string,
          {
            message: SessionV1.User
            part: SessionV1.TextPart
            seen: ReadonlySet<string>
            answer?: MessageID
            superseded?: boolean
          }
        >()
        let ending: MessageID | undefined
        // Stream-interruption auto-resume is bounded per runLoop invocation.
        let resumeAttempts = 0
        // Automatic compaction gets one attempt per caller lineage per run, however
        // it was triggered (exhausted prepared context or reported usage overflow).
        // If the attempt does not make the next generation fit, surface the overflow
        // once instead of stacking silent back-to-back compaction passes.
        const autoCompactionAttempts = new Set<string>()
        // Exhausted prepared context also marks the lineage for replay: only the
        // escalation below adds here, so usage-triggered and manual compaction keep
        // their existing non-replay behavior.
        const exhaustedCompactionAttempts = new Set<string>()
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          const stored = executionOrder(
            yield* MessageV2.filterCompactedEffect(sessionID).pipe(Effect.provideService(Database.Service, database)),
          )
          for (const message of stored) {
            local.set(message.info.id, message)
            unobserved.delete(message.info.id)
          }
          let msgs = executionOrder([
            ...stored,
            ...[...unobserved].flatMap((id) => {
              const message = local.get(id)
              return message ? [message] : []
            }),
          ])
          // Retained queued users precede the compaction task in storage, but
          // are consumed after its replay and that replay's assistant steps.
          const retained = new Set<string>()
          for (const task of msgs.filter(isCompactionTask)) {
            const part = task.parts.find((part) => part.type === "compaction")
            if (!part || part.type !== "compaction" || !part.tail_start_id) continue
            const taskAt = msgs.findIndex((message) => message.info.id === task.info.id)
            const tailAt = msgs.findIndex((message) => message.info.id === part.tail_start_id)
            const summaryAt = msgs.findIndex(
              (message) =>
                message.info.role === "assistant" &&
                message.info.summary === true &&
                message.info.parentID === task.info.id &&
                message.info.finish &&
                !message.info.error,
            )
            const replayAt = msgs.findIndex(
              (message, index) => index > summaryAt && compactionContinuationPromptID(message) !== undefined,
            )
            if (tailAt < 0 || tailAt >= taskAt || summaryAt < taskAt || replayAt <= summaryAt) continue
            const replay = msgs[replayAt]!
            const owner = turnLineage(msgs, replay.info.id)
            const queued = msgs.slice(tailAt, taskAt).filter(isRealUserInput)
            if (!queued.length) continue
            const queuedIDs = new Set<string>(queued.map((message) => message.info.id))
            for (const id of queuedIDs) retained.add(id)
            const laterBoundary = msgs.findIndex((message, index) => index > taskAt && isRealUserInput(message))
            const limit = laterBoundary < 0 ? msgs.length : laterBoundary
            const queueSteps = msgs.slice(replayAt + 1, limit).filter((message) => {
              const parent = message.info.role === "assistant" ? message.info.parentID : message.info.id
              return parent !== undefined && queuedIDs.has(turnLineage(msgs, parent))
            })
            const moved = new Set([...queued, ...queueSteps].map((message) => message.info.id))
            const rest = msgs.filter((message) => !moved.has(message.info.id))
            let after = rest.findIndex((message) => message.info.id === replay.info.id) + 1
            while (after < rest.length) {
              const message = rest[after]!
              const parent = message.info.role === "assistant" ? message.info.parentID : message.info.id
              if (!parent || turnLineage(rest, parent) !== owner) break
              after++
            }
            const sequence = queued.flatMap((user) => [
              user,
              ...queueSteps.filter((message) => {
                const parent = message.info.role === "assistant" ? message.info.parentID : message.info.id
                return parent !== undefined && turnLineage(msgs, parent) === user.info.id
              }),
            ])
            msgs = [...rest.slice(0, after), ...sequence, ...rest.slice(after)]
          }
          for (const [root, state] of pending) {
            // A new real caller takes the next turn after the generation already
            // on the wire. Silent annotations and the root itself do not.
            if (
              stored.some(
                (message) =>
                  isRealUserInput(message) &&
                  turnLineage(stored, message.info.id) !== root &&
                  !state.seen.has(message.info.id),
              )
            )
              state.superseded = true
          }

          const liveWaiters = yield* InstanceState.use(callers, (registry) => waiters(registry, sessionID))
          // An answered nudge is no longer in flight. Keeping it selected here
          // forever hid runner-owned compaction work and settled stale answers.
          const compactionOwed = msgs.some((message) => isCompactionTask(message) && !answered(msgs, message.info.id))
          const active = [...pending.entries()].findLast(
            ([, state]) =>
              (!state.superseded || state.answer !== undefined) && (state.answer === undefined || !compactionOwed),
          )
          const awaiting = active?.[1].message.id
          const target = generationTarget(msgs, liveWaiters, awaiting, retained)
          if (!target) throw new Error("No user message found in stream. This should never happen.")
          const root = isCompactionTask(target)
            ? (compactionPromptID(msgs, target.info.id) ?? turnLineage(msgs, target.info.id))
            : turnLineage(msgs, target.info.id)
          let view = generationView(msgs, target, awaiting)
          // Async input is context for its own turn, never part of the request
          // still finishing an earlier prompt. Silent annotations remain visible.
          const rootIndex = view.findIndex((message) => message.info.id === root)
          const rootAt = rootIndex < 0 ? view.findIndex((message) => message.info.id === target.info.id) : rootIndex
          const scopedLineage = lineageResolver(view)
          const viewIndex = new Map<string, number>(view.map((message, index) => [message.info.id, index]))
          // Compaction bookkeeping belongs to the execution that scheduled it.
          // Resolve that owner causally so another prompt's compaction cannot
          // leak into this request or inflate this turn's step budget.
          const compactionOwners = new Map<string, string | undefined>()
          for (const task of view.filter(isCompactionTask)) {
            compactionOwners.set(task.info.id, compactionPromptID(view, task.info.id))
          }
          const compactionOwner = (message: SessionV1.WithParts) => {
            if (isCompactionTask(message)) return compactionOwners.get(message.info.id)
            if (message.info.role === "assistant" && message.info.summary === true)
              return compactionOwners.get(message.info.parentID)
            return undefined
          }
          view = view.filter((message) => {
            const parent = message.info.role === "assistant" ? message.info.parentID : message.info.id
            if (parent === undefined || (message.info.role === "user" && message.info.noReply === true)) return true
            const compactOwner = compactionOwner(message)
            if (compactOwner !== undefined) return compactOwner === root || (viewIndex.get(compactOwner) ?? -1) < rootAt
            const owner = scopedLineage(parent)
            return owner === root || (viewIndex.get(owner) ?? -1) < rootAt
          })
          const viewLineage = lineageResolver(view)
          const own = view.filter((message) => {
            const parent = message.info.role === "assistant" ? message.info.parentID : message.info.id
            if (parent === undefined) return false
            const compactOwner = compactionOwner(message)
            if (compactOwner !== undefined) return compactOwner === root
            return viewLineage(parent) === root
          })
          const latest = MessageV2.latest(own)
          const { finished: lastFinished, tasks } = latest
          const turn = own.findLast((message) => message.info.role === "assistant")
          const lastAssistant = turn?.info.role === "assistant" ? turn.info : undefined
          const lastUser = target.info
          const state = pending.get(root)
          const step = own.filter(
            (message) => message.info.role === "assistant" && message.info.summary !== true,
          ).length
          const finishNudges = msgs.filter(
            (message) => finishContinuationPromptID(message) !== undefined && viewLineage(message.info.id) === root,
          ).length
          // Every generation consumer below sees the same owner-scoped
          // transcript as the provider request. Plugin/reminder replacements
          // therefore reach the LLM view, and a queued P2 cannot leak into P1's
          // tools or reminders. Canonical `msgs` stays intact for task handling.
          let request = view
          yield* Effect.logInfo("loop", { "session.id": sessionID, promptID: root, step })

          // Snapshot the effective model/variant for this turn. A selection
          // that changed mid-task takes effect here, when the turn starts,
          // without touching the request this turn is already running.
          const selection = yield* turnSelection(sessionID, lastUser)
          const effectiveUser: SessionV1.User = { ...lastUser, model: selection }

          const lastAssistantMsg = turn?.info.role === "assistant" ? turn : undefined
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false

          // Keep explicit completion for work and subagents. Default top-level
          // Work can also end a conversational turn on a clean text reply.
          const activeAgent = yield* agents.get(lastUser.agent)
          const finishRequired = activeAgent !== undefined && activeAgent.finishTool !== false
          const completedFinish = own
            .flatMap((msg) => msg.parts)
            .findLast(
              (part): part is SessionV1.ToolPart =>
                part.type === "tool" && part.tool === FinishTool.id && part.state.status === "completed",
            )
          const termination = completedFinish ? readTermination(completedFinish) : undefined
          // A pending or running tool call on the last assistant message means
          // the turn still has work in flight; finish completing first must not
          // strand it, so the loop keeps going until the tool resolves.
          const hasUnresolvedTools =
            lastAssistantMsg?.parts.some(
              (part) =>
                part.type === "tool" &&
                !part.metadata?.providerExecuted &&
                (part.state.status === "pending" || part.state.status === "running"),
            ) ?? false
          // A turn whose last generation already ended in a terminal error has
          // nothing left to generate. The first run stops in the outcome branch
          // below; this check covers a caller that re-enters the loop (a queued
          // prompt joining a settled run, an idle resume): it must settle on the
          // persisted error instead of spending another request on the same
          // spent prompt. Tool work still in flight keeps its own resolution.
          if (
            lastAssistant?.error !== undefined &&
            answered(view, lastUser.id) &&
            turnLineage(view, lastAssistant.parentID ?? "") === root &&
            !hasUnresolvedTools
          ) {
            yield* Effect.logInfo("prompt already ended terminally; ending the run", {
              "session.id": sessionID,
              messageID: lastAssistant.id,
              promptID: lastUser.id,
              tripped: RepetitionGuard.isStoredError(lastAssistant.error),
            })
            ending = lastAssistant.id
            break
          }

          if (finishRequired && completedFinish && !hasUnresolvedTools) {
            yield* Effect.logInfo("finish tool completed, exiting loop", {
              "session.id": sessionID,
              termination,
            })
            // The generation that completed finish owns the answer, whichever
            // message the stored creation times place last.
            ending = completedFinish.messageID ?? lastAssistant?.id
            break
          }

          if (
            lastAssistant?.finish &&
            !["tool-calls"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastAssistant.parentID === lastUser.id
          ) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            if (
              finishRequired &&
              !completedFinish &&
              !(conversationalFinish(activeAgent, session) && canEndWithText(lastAssistantMsg, own)) &&
              orphan === undefined &&
              lastAssistant.error === undefined &&
              step < (activeAgent?.steps ?? Infinity)
            ) {
              // Review stagnation recovery (issue #171): a review that
              // restates the same completed output across consecutive
              // generations without tool activity gets the recovery nudge
              // toward the existing finish path instead of repeating the
              // generic finish nudge. Any other agent keeps the generic nudge.
              const repeats = ReviewStagnation.resolveRepeats({ repeats: flags.reviewStagnationRepeats })
              const stagnation = isReviewAgent(lastUser.agent)
                ? ReviewStagnation.reviewStagnationState(request, repeats)
                : undefined
              const stagnated = stagnation?.stagnated === true
              // Hard backstop (issue #176): the nudge above is model-dependent,
              // so a review that ignores it can repeat until the step cap. Once
              // the identical run survives a recovery nudge and the turn
              // already delivered a report, the runtime completes the review
              // from that report through the normal finish path rather than
              // asking the model again.
              const backstop = stagnated
                ? ReviewStagnation.reviewStagnationBackstop({
                    messages: request,
                    repeats,
                    recoveryNudge: REVIEW_STAGNATION_NUDGE,
                  })
                : undefined
              if (backstop !== undefined && lastAssistantMsg !== undefined) {
                yield* Effect.logWarning("review ignored the recovery nudge, completing from the established report", {
                  "session.id": sessionID,
                  messageID: lastAssistant.id,
                  repeats: stagnation?.repeats,
                  revision: backstop.report.revision,
                  assessment: backstop.report.assessment,
                })
                const completed = yield* completeStagnatedReview({
                  sessionID,
                  agent: lastUser.agent,
                  messageID: lastAssistantMsg.info.id,
                  messages: request,
                  result: backstop.result,
                })
                // The completed finish part ends the turn at the top of the
                // loop, through the existing finish detection.
                if (completed) continue
                // The gate refused the established report. The backstop never
                // bypasses it, so the review ends here — without a completed
                // finish, which the caller surfaces as a delivery failure —
                // instead of nudging a model that just proved it ignores the
                // nudge.
                yield* Effect.logWarning("review completion backstop refused, ending the review run", {
                  "session.id": sessionID,
                  messageID: lastAssistant.id,
                })
                break
              }
              // A review agent in an active stagnation run gets one slot past the
              // generic budget: the #171 protocol spends a generic nudge before the
              // recovery nudge, and the #176 backstop needs one more generation to
              // honor it. Capping at the generic count would kill the run one nudge
              // before the backstop (or the model's own finish) can end it. The
              // flow stays strictly bounded either way.
              const maxNudges = MAX_FINISH_NUDGES + (stagnated ? 1 : 0)
              if (finishNudges >= maxNudges) {
                const error = new NamedError.Unknown({
                  message: `The assistant did not complete the required finish tool after ${maxNudges} nudges. The turn was stopped to prevent an unbounded continuation loop. Set agent.<name>.finishTool to false for agents that must end turns without finish.`,
                }).toObject()
                yield* sessions.updateMessage({
                  ...lastAssistant,
                  finish: "error",
                  error,
                  time: { ...lastAssistant.time, completed: lastAssistant.time.completed ?? Date.now() },
                })
                yield* events.publish(Session.Event.Error, { sessionID, error })
                yield* Effect.logWarning(
                  "assistant did not complete the finish tool after the nudge limit; ending loop",
                  {
                    "session.id": sessionID,
                    messageID: lastAssistant.id,
                    nudges: finishNudges,
                  },
                )
                ending = lastAssistant.id
                break
              }
              if (state?.superseded) {
                // The exhausted budget above still stamps its terminal error.
                // Otherwise settle this generation and let the new caller enter
                // with its own prompt and budget instead of spending another nudge.
                ending = lastAssistant.id
                break
              }
              if (stagnated) {
                yield* Effect.logWarning("review repeated identical output without progress, sending recovery nudge", {
                  "session.id": sessionID,
                  messageID: lastAssistant.id,
                  repeats: stagnation.repeats,
                  threshold: repeats,
                })
              } else {
                yield* Effect.logWarning("assistant ended without the finish tool, nudging", {
                  "session.id": sessionID,
                  messageID: lastAssistant.id,
                })
              }
              const nudge: SessionV1.User = {
                id: MessageID.ascending(),
                sessionID,
                role: "user",
                agent: lastUser.agent,
                model: selection,
                time: { created: Date.now() },
              }
              yield* sessions.updateMessage(nudge)
              const nudgePart: SessionV1.TextPart = {
                id: PartID.ascending(),
                messageID: nudge.id,
                sessionID,
                type: "text",
                text: stagnated ? REVIEW_STAGNATION_NUDGE : FINISH_NUDGE,
                synthetic: true,
                // The nudge continues this prompt's turn, so the answer that
                // obeys it answers this prompt and its caller settles on that
                // answer (issue #783). Naming the prompt also keeps the nudge
                // from reading as input a caller submitted.
                metadata: {
                  [FINISH_CONTINUATION]: {
                    promptID: turnLineage(msgs, lastUser.id),
                    sequence:
                      msgs.filter(
                        (message) =>
                          continuationPromptID(message) !== undefined && viewLineage(message.info.id) === root,
                      ).length + 1,
                    assistantIDs: own
                      .filter((message) => message.info.role === "assistant")
                      .map((message) => message.info.id),
                  },
                },
              }
              yield* sessions.updatePart(nudgePart)
              // This nudge is owed the next generation: keep it in flight so the
              // turn cannot be re-derived as the prompt that already ended.
              pending.set(root, {
                message: nudge,
                part: nudgePart,
                seen: new Set(msgs.filter(isRealUserInput).map((message) => message.info.id)),
              })
              local.set(nudge.id, { info: nudge, parts: [nudgePart] })
              unobserved.add(nudge.id)
              continue
            }
            if (finishRequired && activeAgent?.steps !== undefined && !completedFinish && step >= activeAgent.steps) {
              yield* Effect.logWarning("run reached the agent step cap without a completed finish tool; ending loop", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                step,
                maxSteps: activeAgent.steps,
                nudges: finishNudges,
              })
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            ending = lastAssistant.id
            break
          }

          if (step === 0)
            yield* title({
              session,
              modelID: selection.modelID,
              providerID: selection.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(selection.providerID, selection.modelID, sessionID)
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser: effectiveUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            const promptID = compactionPromptID(msgs, lastUser.id) ?? root
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
              replay: exhaustedCompactionAttempts.has(promptID),
              promptID: MessageID.make(promptID),
            })
            if (result === "stop") break
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            !autoCompactionAttempts.has(root) &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            autoCompactionAttempts.add(root)
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: selection, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step + 1 >= maxSteps
          request = yield* SessionReminders.apply({ messages: request, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: selection.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)
          local.set(msg.id, { info: msg, parts: [] })
          unobserved.add(msg.id)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
              resumeAttempt: resumeAttempts,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = request.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops()

            const { tools, deferred } = yield* SessionTools.resolve({
              agent,
              session,
              model,
              processor: handle,
              userTools: lastUser.tools,
              bypassAgentCheck,
              messages: request,
              promptOps,
            }).pipe(
              Effect.provideService(Session.Service, sessions),
              Effect.provideService(Agent.Service, agents),
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(ToolCatalog.Service, catalog),
              Effect.provideService(Config.Service, config),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(RuntimeFlags.Service, flags),
            )

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 0)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: request })

            const [skills, env, instructions, mcpInstructions, toolOverview, effortContext] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model),
              instruction.system().pipe(Effect.orDie),
              sys.mcp(agent, session.permission),
              catalog.overview(session.id),
              Effect.gen(function* () {
                // Resolve like finish (session, config, then medium) from the
                // current row on every step; updates affect the next request,
                // while this one stays fixed. A missing row falls back to the
                // session snapshot before building effort-sensitive guidance.
                const effortConfig = yield* config.get()
                const configEffort =
                  typeof effortConfig.agent?.effort === "string" ? effortConfig.agent.effort : undefined
                const effortSession = yield* sessions
                  .get(sessionID)
                  .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(session)))
                const effort = AgentEffort.resolve(
                  readAgentEffort(effortSession.metadata),
                  AgentEffort.resolve(configEffort),
                )
                return {
                  effortConfig,
                  effort,
                  delegation: yield* sys.delegation(agent, session.permission, effort),
                }
              }),
            ])
            const { effortConfig, effort, delegation } = effortContext
            const isDefaultPrimary = yield* agents
              .defaultInfo()
              .pipe(Effect.map((info) => info.name === agent.name && agent.mode !== "subagent"))
              .pipe(Effect.catchCause(() => Effect.succeed(false)))
            // Compaction can drop the write markers from the visible history, so a
            // compacted session keeps the policy on: it was long enough to compact.
            const sessionWroteFiles = request.some(
              (msg) =>
                (msg.info.role === "assistant" && msg.info.summary === true) ||
                msg.parts.some(
                  (part) =>
                    part.type === "compaction" || declaresFileWrites(part as Parameters<typeof declaresFileWrites>[0]),
                ),
            )
            const showEffortProcess =
              agent.name !== "think" && !isReviewAgent(agent.name) && (sessionWroteFiles || effort === "fast")
            const memory =
              MemoryRuntime.enabled() && !session.parentID
                ? yield* Effect.gen(function* () {
                    const fromView = request.find((item) => item.info.id === root)
                    const current = MemoryRuntime.userText(fromView?.parts ?? [])
                    if (current) memorizedTasks.set(root, current)
                    if (!fromView && !memorizedTasks.has(root)) {
                      // Compaction can move the original prompt out of the model projection.
                      // Read its durable row once per run; never store the transcript here.
                      const found = yield* sessions.findMessage(sessionID, (item) => item.info.id === root)
                      const text = Option.isSome(found) ? MemoryRuntime.userText(found.value.parts) : ""
                      memorizedTasks.set(root, text)
                    }
                    const project = MemoryRuntime.projectKey(session.projectID, session.directory)
                    const task = memorizedTasks.get(root) || MemoryRuntime.userText(lastUserMsg?.parts ?? [])
                    return yield* MemoryRuntime.access((store) =>
                      memoryRecall.prepare(
                        store,
                        {
                          root,
                          project,
                          session: sessionID,
                          task,
                          visible: [
                            ...instructions,
                            ...request.slice(-16).map((item) => MemoryRuntime.userText(item.parts).slice(0, 1500)),
                          ].join("\n"),
                        },
                        (db, input) =>
                          searchMemory(db, input.project, input.task, {
                            confirmed: true,
                            excludeSession: input.session,
                          }),
                      ),
                    )
                  }).pipe(Effect.catch(() => Effect.succeed(undefined)))
                : undefined
            const system = [
              ...env,
              ...instructions,
              ...(memory ? [memory.text] : []),
              ...(mcpInstructions ? [mcpInstructions] : []),
              ...(toolOverview ? [toolOverview] : []),
              ...(!session.parentID && agent.name === "work" ? [SESSION_CONTINUITY] : []),
              ...(skills ? [skills] : []),
              ...(delegation ? [delegation] : []),
              ...(isDefaultPrimary ? [PROMPT_SCOPE_CONTRACT] : []),
              ...(isDefaultPrimary && sessionWroteFiles ? [PROMPT_REVIEW_POLICY] : []),
              // Reviewer sessions keep their own structured-report contract and
              // must not recursively review themselves. Think keeps its own
              // effort-scaled research guidance instead of the Work process block.
              ...(showEffortProcess ? [EFFORT_PROCESS[effort]] : []),
              // Think always receives its effective level for research depth.
              ...(agent.name === "think" ? [`## Agent effort: ${effort}`] : []),
            ]
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            // Dynamic context reduction: the model sees a projection of the history, sized against
            // the real request (system prompt and tool definitions included). Canonical history is
            // untouched; the report is published for clients to render.
            const reduction = ContextReduction.reduce({
              // Only the transcript this generation owns. A newer prompt that
              // arrived behind an unanswered one (or behind a recovery
              // instruction) belongs to its own caller and is answered on its
              // own turn; quoting its text here would answer the wrong caller.
              messages: request,
              envelope: {
                system,
                tools: Object.entries(tools)
                  .filter(([name]) => !deferred.has(name))
                  .map(([name, tool]) => ({
                    name,
                    description: (tool as { description?: string }).description,
                  })),
                extra: isLastStep ? [MAX_STEPS_PROMPT] : [],
              },
              model,
              config: effortConfig.context,
            })
            if (
              reduction.report.outcome === "exhausted" &&
              reduction.report.limit !== undefined &&
              reduction.report.tokens > reduction.report.limit &&
              (yield* config.get()).compaction?.auto !== false &&
              !view.some(
                (message) => isCompactionTask(message) && compactionPromptID(view, message.info.id) === root,
              ) &&
              !autoCompactionAttempts.has(root)
            ) {
              autoCompactionAttempts.add(root)
              exhaustedCompactionAttempts.add(root)
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: selection,
                auto: true,
              })
              handle.message.finish = "stop"
              handle.message.time.completed = Date.now()
              yield* sessions.updateMessage(handle.message)
              return "continue" as const
            }
            yield* events
              .publish(SessionEvent.Context.Prepared, {
                sessionID,
                timestamp: yield* DateTime.now,
                ...reduction.report,
              })
              .pipe(Effect.ignore)
            const modelMsgs = yield* MessageV2.toModelMessagesEffect([...reduction.messages], model)
            const result = yield* handle.process({
              user: effectiveUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages: [
                ...modelMsgs,
                ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
              ],
              tools,
              deferredTools: [...deferred],
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            })

            if (memory && !handle.message.error) {
              const project = MemoryRuntime.projectKey(session.projectID, session.directory)
              yield* MemoryRuntime.access((store) =>
                memoryRecall.markUsed(store, project, `${sessionID}:${root}`, memory.ids),
              ).pipe(Effect.ignore)
            }

            if (handle.resuming) {
              resumeAttempts++
              // The next loop reloads persisted parts and builds a NEW request.
              return "continue" as const
            }

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") {
              // Issue #738: bounded repetition-guard recovery. A tripped guard
              // leaves the partial text persisted and the error on the
              // assistant message; once per prompt lineage, inject a synthetic
              // recovery user message and let the model try again with the
              // guard still armed. A second trip terminates with the error
              // surfaced.
              if (RepetitionGuard.isStoredError(handle.message.error)) {
                // Re-read history before choosing to inject. A prompt queued
                // while this generation was streaming is newer real input: the
                // recovery nudge must never be appended after it. Doing so
                // answers the older prompt's continuation in place of the
                // queued prompt, which then stays unanswered forever (#410).
                // The aborted prompt ends here and the queued prompt gets its
                // own turn from its own caller.
                const current = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
                  Effect.provideService(Database.Service, database),
                )
                const ordered = executionOrder(current)
                const lineage = turnLineage(ordered, lastUser.id)
                const recoveries = repetitionRecoveries(ordered, lineage)
                // Only messages persisted after this turn's own prompt can be
                // newer input; if the prompt is not in the re-read history there
                // is nothing to compare against.
                const lastUserAt = ordered.findLastIndex((message) => message.info.id === lastUser.id)
                const waiting = lastUserAt < 0 ? undefined : ordered.slice(lastUserAt + 1).find(isRealUserInput)
                if (recoveries < REPETITION_RECOVERY_MAX && waiting === undefined) {
                  const detail = repetitionGuardDetail(handle.message.error)
                  yield* Effect.logWarning("repetition guard tripped; recovering once with a synthetic continuation", {
                    "session.id": sessionID,
                    messageID: handle.message.id,
                    promptID: lineage,
                    detail,
                  })
                  const recovery: SessionV1.User = {
                    id: MessageID.ascending(),
                    sessionID,
                    role: "user",
                    agent: lastUser.agent,
                    model: selection,
                    time: { created: Date.now() },
                  }
                  yield* sessions.updateMessage(recovery)
                  const recoveryPart: SessionV1.TextPart = {
                    id: PartID.ascending(),
                    messageID: recovery.id,
                    sessionID,
                    type: "text",
                    text: repetitionRecoveryMessage(detail),
                    synthetic: true,
                    // Recognised by result ownership and the persisted budget.
                    metadata: {
                      [REPETITION_RECOVERY]: {
                        promptID: lineage,
                        attempt: recoveries + 1,
                        sequence:
                          ordered.filter(
                            (message) =>
                              continuationPromptID(message) !== undefined &&
                              turnLineage(ordered, message.info.id) === lineage,
                          ).length + 1,
                        assistantIDs: [
                          ...own
                            .filter((message) => message.info.role === "assistant")
                            .map((message) => message.info.id),
                          handle.message.id,
                        ],
                      },
                    },
                  }
                  yield* sessions.updatePart(recoveryPart)
                  pending.set(lineage, {
                    message: recovery,
                    part: recoveryPart,
                    seen: new Set(ordered.filter(isRealUserInput).map((message) => message.info.id)),
                  })
                  local.set(recovery.id, { info: recovery, parts: [recoveryPart] })
                  unobserved.add(recovery.id)
                  return "continue" as const
                }
                if (waiting !== undefined && recoveries < REPETITION_RECOVERY_MAX)
                  yield* Effect.logInfo("repetition guard tripped while newer input waits; ending this prompt", {
                    "session.id": sessionID,
                    messageID: handle.message.id,
                    promptID: lineage,
                    queued: waiting.info.id,
                  })
                return "break" as const
              }
              return "break" as const
            }
            if (result === "compact") {
              // This lineage already spent its one automatic compaction (above or
              // at the loop top). A second pass re-summarizes the same history and,
              // in replay, brings the same oversized request back, so the passes
              // stack back-to-back without converging.
              if (autoCompactionAttempts.has(root)) {
                const overflow = handle.overflowError
                if (!overflow) {
                  // No provider rejection: only the local usage threshold tripped
                  // again on an answered generation. Keep the turn working instead
                  // of compacting the same history twice.
                  yield* Effect.logWarning("skipping repeated automatic compaction for an answered prompt", {
                    "session.id": sessionID,
                    messageID: handle.message.id,
                    promptID: root,
                  })
                  return "continue" as const
                }
                // The provider rejected the request outright after a fresh
                // compaction: a real dead end. The processor already published
                // this exact error; persist the same payload without a second event.
                handle.message.error = overflow
                handle.message.finish = "error"
                handle.message.time.completed = Date.now()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
              autoCompactionAttempts.add(root)
              // Compaction runs as the next provider task, so it samples the
              // selection now instead of using this turn's snapshot: a change
              // that landed while this turn was streaming is already active.
              const latestSelection = yield* turnSelection(sessionID, lastUser)
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: latestSelection,
                auto: true,
                // The processor's own outcome, not the finish marker: a completed
                // earlier step leaves finish set when a later step hard-overflows.
                overflow: handle.overflowError !== undefined,
              })
            }
            return "continue" as const
          }).pipe(
            Effect.ensuring(Effect.andThen(catalog.release(sessionID), instruction.clear(handle.message.id))),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          // This generation answered the continuation this run injected, when
          // that is the turn it ran for. Record it so the next iteration derives
          // the turn from it rather than from stored creation times.
          const generated = yield* MessageV2.get({ sessionID, messageID: msg.id }).pipe(
            Effect.provideService(Database.Service, database),
            Effect.catch(() => Effect.succeed(undefined)),
          )
          if (generated) {
            // A finished run's outcome already lives in the transcript, so it is not
            // copied into memory: an episodic "finish <first words>" row per run buried
            // the notes that came from observed signals (acceptance test Dec 29: three
            // of four rows were finish noise at zero usage). Only observed tool outcomes
            // are recorded here.
            const notes = MemoryRuntime.enabled() && !session.parentID ? MemoryRuntime.toolNotes(generated) : []
            if (notes.length) {
              const key = MemoryRuntime.projectKey(session.projectID, session.directory)
              yield* MemoryRuntime.access((store) => notes.map((note) => store.save(key, note))).pipe(
                Effect.catch(() =>
                  memoryWriteFailed("Silvercode could not save all test observations. The current task will continue."),
                ),
              )
            }
            local.set(msg.id, generated)
            unobserved.delete(msg.id)
          }
          if (state !== undefined && lastUser.id === state.message.id) state.answer = msg.id
          ending = msg.id
          if (outcome === "break") break
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        // Settle on the generation this run ended with. `lastAssistant` picks the
        // newest message by stored creation time, which a clock step can place
        // ahead of the answer that actually finished the turn.
        if (ending !== undefined) {
          const settled = yield* sessions
            .findMessage(sessionID, (message) => message.info.id === ending)
            .pipe(Effect.orDie)
          if (Option.isSome(settled)) return settled.value
        }
        return yield* lastAssistant(sessionID)
      },
    )

    // A crash mid-run leaves tool parts marked pending/running, text and
    // reasoning parts without an end time, and assistant messages without a
    // completion time, with no surviving fiber or background job to settle
    // them (#411). Runners serialize per session, so when a run exits nothing
    // in this process can still own those parts: settle them so replay,
    // transport and status never rehydrate them as active forever.
    const settleOrphanedParts = Effect.fn("SessionPrompt.settleOrphanedParts")(function* (sessionID: SessionID) {
      const msgs = yield* sessions.messages({ sessionID }).pipe(Effect.catch(() => Effect.succeed(null)))
      if (!msgs) return
      const now = Date.now()
      for (const msg of msgs) {
        // Only assistant messages: user text parts never carry a time in
        // normal flow, and touching them would re-publish them as updates.
        if (msg.info.role !== "assistant") continue
        for (const part of msg.parts) {
          if (part.type === "tool" && (part.state.status === "pending" || part.state.status === "running")) {
            const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
            yield* sessions
              .updatePart({
                ...part,
                state: {
                  ...part.state,
                  status: "error",
                  error: "Tool execution aborted",
                  metadata: { ...metadata, interrupted: true },
                  time: { start: "time" in part.state ? part.state.time.start : now, end: now },
                },
              } as SessionV1.Part)
              .pipe(Effect.catch((error) => Effect.logWarning("failed to settle orphaned tool part", { error })))
            continue
          }
          if ((part.type === "text" || part.type === "reasoning") && part.time?.end === undefined) {
            yield* sessions
              .updatePart({
                ...part,
                recovery: "orphaned",
                time: { start: part.time?.start ?? now, end: now },
              } as SessionV1.Part)
              .pipe(Effect.catch((error) => Effect.logWarning("failed to settle orphaned text part", { error })))
          }
        }
        if (msg.info.role === "assistant" && msg.info.time.completed === undefined) {
          yield* sessions
            .updateMessage({ ...msg.info, time: { ...msg.info.time, completed: now } })
            .pipe(Effect.catch((error) => Effect.logWarning("failed to settle orphaned message", { error })))
        }
      }
    })

    const loopWithEpoch = Effect.fn("SessionPrompt.loop")(function* (input: LoopInput, initialEpoch?: number) {
      // A loop call arriving while another run is active joins that run and
      // its own runLoop work never executes (the runner keeps a single run),
      // so the caller's freshly persisted user message could stay unanswered
      // while the caller received the old run's result (#410). Re-enter until
      // a run has actually answered this caller's message; if a newer user
      // message overtook it and got answered instead, return the latest state
      // rather than spinning on a superseded prompt.
      // A cancel that happens while a prompt/command is preparing or while this
      // caller is waiting to (re-)enter the loop must not be followed by a fresh
      // run: cancel releases callers already submitted to the session.
      const epoch = initialEpoch ?? (yield* state.cancelEpoch(input.sessionID))
      let last: SessionV1.WithParts | undefined
      let joined: SessionV1.WithParts | undefined
      while (true) {
        if ((yield* state.cancelEpoch(input.sessionID)) !== epoch) {
          yield* state.awaitCancel(input.sessionID)
          return yield* cancelledCallerResult(input, last)
        }
        // Register this caller for as long as it is inside the run, so target
        // selection can tell a prompt that is actually awaited from one whose
        // caller already settled (a queued prompt released by cancel).
        const callerID = input.messageID
        const result = yield* Effect.acquireUseRelease(
          callerID === undefined
            ? Effect.void
            : InstanceState.useEffect(callers, (registry) =>
                Effect.sync(() => callerWaiting(registry, input.sessionID, callerID)),
              ),
          () =>
            state.ensureRunning(
              input.sessionID,
              lastAssistant(input.sessionID),
              runLoop(input.sessionID).pipe(Effect.ensuring(settleOrphanedParts(input.sessionID))),
            ),
          () =>
            callerID === undefined
              ? Effect.void
              : InstanceState.useEffect(callers, (registry) =>
                  Effect.sync(() => callerSettled(registry, input.sessionID, callerID)),
                ),
        )
        // A run that returns the same terminal assistant again produced no new
        // work for this caller, so re-entering cannot answer it.
        const repeated = joined !== undefined && joined.info.id === result.info.id
        joined = result
        last = result
        if (
          !input.messageID ||
          (result.info.role === "assistant" && result.info.parentID === input.messageID && settledAnswer(result))
        )
          return result
        // Checked before every other re-entry path: once the run this caller joined was
        // cancelled, no queued prompt (this one or a newer one) may start a fresh run.
        if ((yield* state.cancelEpoch(input.sessionID)) !== epoch) {
          yield* state.awaitCancel(input.sessionID)
          return yield* cancelledCallerResult(input, result)
        }

        const stored = yield* sessions
          .messages({ sessionID: input.sessionID })
          .pipe(Effect.catch(() => Effect.succeed(null)))
        if (!stored) {
          if (!input.messageID) return result
          return yield* terminalResult(
            input,
            new NamedError.Unknown({
              message: "Could not read the session transcript to determine this prompt’s result.",
            }).toObject(),
            true,
          )
        }
        const msgs = executionOrder(stored)
        // Issue #738/#410: each caller settles on the answer to its own prompt.
        // A repetition recovery continues the prompt it declares, so the
        // recovery's answer - or the terminal guard error that ended the
        // lineage - belongs to that prompt, and to no other caller. Matching by
        // lineage also keeps a spent lineage from being regenerated: the run
        // ended terminally, so any further request would be a fresh budget for
        // the same aborted prompt.
        const lineage = turnLineage(msgs, input.messageID)
        // The run returned the generation it ended with. When that generation
        // answers this caller's prompt - directly, or through the runner's own
        // finish continuation of it (issue #783) - it is this caller's answer,
        // whatever order the stored transcript puts the messages in. A
        // continuation says no more than that: an answer to a different prompt
        // still falls through to the checks below.
        const owns =
          result.info.role === "assistant" &&
          result.info.parentID !== undefined &&
          turnLineage(msgs, result.info.parentID) === lineage
        if (owns && settledAnswer(result)) return result
        const answer = promptAnswer(msgs, lineage)
        if (answer) return answer
        if (repeated) {
          // Preserve the pre-existing supersession outcome only when this
          // repeated result directly answers a newer real user prompt. Other
          // prompts' recovery and continuation answers remain non-transferable.
          const ours = msgs.findIndex((message) => message.info.id === input.messageID)
          const parentID = result.info.role === "assistant" ? result.info.parentID : undefined
          // A settled newer answer does not by itself prove this caller was
          // consumed. Require an own completed tool-calls generation first.
          const ownsToolStep = msgs.some(
            (message) =>
              message.info.role === "assistant" &&
              message.info.parentID === input.messageID &&
              message.info.finish === "tool-calls",
          )
          const superseded =
            ownsToolStep &&
            parentID !== undefined &&
            settledAnswer(result) &&
            msgs.slice(ours + 1).some((message) => isRealUserInput(message) && message.info.id === parentID)
          if (superseded) return result
          // A stale, already-answered continuation can keep returning an
          // assistant from another prompt. Stop without misattributing it to
          // this caller, and persist an honest error on the unanswered prompt.
          return yield* terminalResult(
            input,
            new NamedError.Unknown({
              message: "The session made no progress and could not answer this prompt. Please retry.",
            }).toObject(),
            true,
          )
        }
      }
    })

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = (input) => loopWithEpoch(input)

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* state.awaitCancel(input.sessionID)
      const epoch = yield* state.cancelEpoch(input.sessionID)
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const templateCommand = yield* Effect.promise(async () => cmd.template)

      const placeholders = templateCommand.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const results = yield* Effect.promise(() =>
          Promise.all(
            shellMatches.map(
              async ([, cmd]) =>
                // A `!` block that hangs would wedge command expansion forever;
                // kill it instead and let nothrow surface the failure as text.
                (
                  await Process.text([cmd], {
                    shell: sh,
                    nothrow: true,
                    abort: AbortSignal.timeout(SHELL_BLOCK_TIMEOUT_MS),
                  })
                ).text,
            ),
          ),
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* promptWithEpoch(
        {
          sessionID: input.sessionID,
          messageID: input.messageID,
          model: userModel,
          agent: userAgent,
          parts,
          variant: input.variant,
        },
        epoch,
      )
      if ((yield* state.cancelEpoch(input.sessionID)) !== epoch) return result
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      cancelForeground,
      cancelBackground,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
  // The user message this loop call must answer; used to detect a joined run
  // that never processed it (#410).
  messageID: Schema.optional(MessageID),
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    ToolCatalog.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
    locationServiceMapNode,
  ],
})

export * as SessionPrompt from "./prompt"
