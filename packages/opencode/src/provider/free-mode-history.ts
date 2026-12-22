import { and, desc, eq, gte, inArray, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { FreeModeRanking } from "./free-mode-ranking"
import { FrustrationDetection } from "./frustration-detection"

const FOLLOWUP_WINDOW_MS = 30 * 60_000

export function outcome(
  message: Pick<SessionV1.Assistant, "error" | "finish">,
): FreeModeRanking.Observation["outcome"] {
  const error = message.error
  if (!error)
    return message.finish && !["error", "unknown", "content-filter"].includes(message.finish) ? "success" : "unknown"
  if (SessionV1.APIError.isInstance(error)) {
    const status = error.data.statusCode
    if (error.data.metadata?.code === "ProviderHeaderTimeoutError") return "timeout"
    if (
      status === 408 ||
      status === 504 ||
      status === 524 ||
      /\b(?:headers?|request|stream|response|connection|network) (?:timeout|timed out)\b/i.test(error.data.message)
    )
      return "timeout"
    if (status === 429 || (status !== undefined && status >= 500) || error.data.isRetryable) return "error"
  }
  // Aborts, auth errors and unrelated 4xx/config/policy errors are not model quality evidence.
  return "unknown"
}

export const read = Effect.fn("FreeModeHistory.read")(function* (input: {
  db: Database.Interface["db"]
  directory: string
  providerID: string
  modelID: string
  now: number
}) {
  const nextMessage = sql<string | null>`(
    SELECT n.id FROM message AS n
    WHERE n.session_id = ${MessageTable.session_id}
      AND (n.time_created > ${MessageTable.time_created} OR (n.time_created = ${MessageTable.time_created} AND n.id > ${MessageTable.id}))
    ORDER BY n.time_created, n.id LIMIT 1
  )`
  const rows = yield* input.db
    .select({ id: MessageTable.id, message: MessageTable.data, nextMessage })
    .from(MessageTable)
    .innerJoin(SessionTable, eq(SessionTable.id, MessageTable.session_id))
    .where(
      and(
        eq(SessionTable.directory, input.directory),
        gte(MessageTable.time_created, input.now - FreeModeRanking.WINDOW_MS),
        eq(sql`json_extract(${MessageTable.data}, '$.role')`, "assistant"),
        eq(sql`json_extract(${MessageTable.data}, '$.providerID')`, input.providerID),
        eq(sql`json_extract(${MessageTable.data}, '$.modelID')`, input.modelID),
        sql`json_extract(${MessageTable.data}, '$.time.completed') IS NOT NULL`,
      ),
    )
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(FreeModeRanking.MAX_PER_ROUTE)
  if (!rows.length) return []
  // Reviews are assessed by the existing structured finish metadata, never by
  // scanning chat text for emotion, feedback or a guessed correction.
  const reviewParts = yield* input.db
    .select({ id: PartTable.message_id, data: PartTable.data })
    .from(PartTable)
    .where(
      and(
        inArray(
          PartTable.message_id,
          rows.map((row) => row.id),
        ),
        eq(sql`json_extract(${PartTable.data}, '$.type')`, "tool"),
        eq(sql`json_extract(${PartTable.data}, '$.tool')`, "finish"),
        sql`json_extract(${PartTable.data}, '$.state.metadata.review.reviews') > 0`,
      ),
    )
  const review = new Map<string, boolean>()
  for (const row of reviewParts) {
    const data = row.data as SessionV1.ToolPart
    if (data.state.status !== "completed" && data.state.status !== "error") continue
    const item = data.state.metadata?.review
    if (!item || typeof item !== "object" || !("blockingFindings" in item) || !("verdict" in item)) continue
    if (typeof item.blockingFindings === "number" && item.blockingFindings > 0) {
      review.set(row.id, true)
      continue
    }
    if (typeof item.verdict === "string" && item.verdict.toLowerCase() === "approved" && !review.has(row.id)) {
      review.set(row.id, false)
    }
  }
  const followups = rows.flatMap((row) =>
    row.nextMessage ? [row.nextMessage as typeof MessageTable.$inferSelect.id] : [],
  )
  const friction = new Map<string, boolean>()
  if (followups.length) {
    const cutoff = new Map(
      rows.flatMap((row) => {
        const message = row.message as SessionV1.Assistant
        return row.nextMessage && !message.summary && message.time.completed !== undefined
          ? [[row.nextMessage, message.time.completed] as const]
          : []
      }),
    )
    const parts = yield* input.db
      .select({ id: PartTable.message_id, data: PartTable.data, at: MessageTable.time_created })
      .from(PartTable)
      .innerJoin(MessageTable, eq(MessageTable.id, PartTable.message_id))
      .where(
        and(
          inArray(PartTable.message_id, followups),
          eq(sql`json_extract(${MessageTable.data}, '$.role')`, "user"),
          eq(sql`json_extract(${PartTable.data}, '$.type')`, "text"),
        ),
      )
    for (const part of parts) {
      const completed = cutoff.get(part.id)
      if (completed === undefined || part.at < completed || part.at - completed > FOLLOWUP_WINDOW_MS) continue
      const data = part.data as SessionV1.TextPart
      if (data.type !== "text" || data.synthetic || data.ignored || data.text.trim().startsWith("/")) continue
      if (!FrustrationDetection.hasProse(data.text)) continue
      const signal = FrustrationDetection.detect(data.text)
      friction.set(part.id, (friction.get(part.id) ?? false) || signal.attributed)
    }
  }
  return rows.map((row): FreeModeRanking.Observation => {
    const message = row.message as SessionV1.Assistant
    return {
      at: message.time.completed ?? message.time.created,
      ttft: message.ttft,
      tokensPerSecond: message.tokensPerSecond,
      outcome: outcome(message),
      rework: review.get(row.id),
      friction: row.nextMessage && !message.summary ? friction.get(row.nextMessage) : undefined,
    }
  })
})

export * as FreeModeHistory from "./free-mode-history"
