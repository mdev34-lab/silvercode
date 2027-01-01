/** A refusal that recovers on its own within seconds. */
export const TRANSIENT_MS = 15_000
/** Longest cooldown a `retry-after` header may ask for on a transient refusal. */
export const TRANSIENT_MAX_MS = 5 * 60_000
/** Floor for a quota refusal, so a route refused at 23:59 does not return a minute later. */
export const QUOTA_MIN_MS = 15 * 60_000
const QUOTA_MAX_MS = 24 * 60 * 60_000
/** How much of a refusal body is inspected for quota wording. */
export const BODY_LIMIT = 2 * 1024

// Wording providers use when the account, not the request, is out of budget.
const QUOTA = /(daily|per[-_ ]?day|quota|exhaust|insufficient[_-]?quota|credit|allowance)/i
// The narrower set that says the allowance is spent until a window resets. A body
// that merely mentions quota can still be a per-minute limit, so only this wording
// justifies holding the route until the next UTC midnight.
const DAILY = /(daily|per[-_ ]?day|reset[s]?\s+(?:at|on)\s+midnight|until\s+(?:the\s+)?next\s+day)/i

/**
 * How long a free route stays out of rotation after a provider refused a request.
 *
 * A short fixed cooldown is right for a transient refusal and wrong for an exhausted
 * daily allowance: the route comes back at the front of the ranking on the next turn
 * and every turn after it fails the same way. Free tiers reset on a daily boundary, so
 * a daily refusal holds the route until the next UTC midnight.
 *
 * The wording has to earn that hold. A provider that names a short `retry-after` is
 * telling us when it recovers, and many APIs say "quota" for a per-minute limit, so a
 * short hint wins over the wording; quota wording without a daily marker holds for the
 * floor rather than the rest of the day.
 */
export function forResponse(input: { status: number; retryAfter?: string | null; body?: string; now: number }) {
  if (input.status !== 429 && input.status < 500) return 0
  const retry = retryAfterMs(input.retryAfter, input.now)
  // A short retry-after is the provider saying when to come back, which is the one
  // thing a spent daily allowance would not say. Honour it even when the body
  // mentions quota: many APIs use that word for per-minute limits, and benching a
  // route until midnight on one of those costs the user a whole day of free turns.
  if (retry > 0 && retry <= TRANSIENT_MAX_MS) return retry
  // A 5xx can carry a spent allowance too, so the wording decides, not the status.
  if (input.body && DAILY.test(input.body)) {
    const boundary = nextUtcMidnight(input.now) - input.now
    return Math.min(QUOTA_MAX_MS, Math.max(QUOTA_MIN_MS, boundary, retry))
  }
  // Quota wording without a daily marker is a budget refusal with no reset time we
  // can trust, so hold it for the floor instead of the rest of the day.
  if (input.body && QUOTA.test(input.body)) return Math.min(QUOTA_MAX_MS, Math.max(QUOTA_MIN_MS, retry))
  return retry > 0 ? Math.min(TRANSIENT_MAX_MS, retry) : TRANSIENT_MS
}

/**
 * The first `limit` characters of a refusal body, read from a clone so the response
 * handed back to the caller keeps its own body.
 */
export async function readBody(response: Response, limit = BODY_LIMIT) {
  const reader = response.clone().body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    // A body that cannot be read is no reason to lose the cooldown.
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return text.slice(0, limit)
}

/** `retry-after` is either delta-seconds or an HTTP-date; both are honored. */
function retryAfterMs(value: string | null | undefined, now: number) {
  if (!value) return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : 0
}

function nextUtcMidnight(now: number) {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
}

export * as FreeModeCooldown from "./free-mode-cooldown"
