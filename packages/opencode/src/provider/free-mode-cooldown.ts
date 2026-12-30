export * as FreeModeCooldown from "./free-mode-cooldown"

/** A refusal that recovers on its own within seconds. */
export const TRANSIENT_MS = 15_000
/** Longest cooldown a `retry-after` header may ask for on a transient refusal. */
export const TRANSIENT_MAX_MS = 5 * 60_000
/** Floor for a quota refusal, so a route refused at 23:59 does not return a minute later. */
export const QUOTA_MIN_MS = 15 * 60_000

// Wording providers use when the account, not the request, is out of budget.
const QUOTA = /(daily|per[-_ ]?day|quota|exhaust|insufficient[_-]?quota|credit|allowance)/i

/**
 * How long a free route stays out of rotation after a provider refused a request.
 *
 * A short fixed cooldown is right for a transient refusal and wrong for an exhausted
 * quota: the route comes back at the front of the ranking on the next turn and every
 * turn after it fails the same way. Free tiers reset on a daily boundary, so a quota
 * refusal holds the route until the next UTC midnight instead.
 */
export function forResponse(input: { status: number; retryAfter?: string | null; body?: string; now: number }) {
  if (input.status !== 429 && input.status < 500) return 0
  const seconds = Number(input.retryAfter ?? "")
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(TRANSIENT_MAX_MS, seconds * 1000)
  if (input.status === 429 && input.body && QUOTA.test(input.body)) {
    const boundary = nextUtcMidnight(input.now) - input.now
    return Math.max(QUOTA_MIN_MS, Math.min(24 * 60 * 60_000, boundary))
  }
  return TRANSIENT_MS
}

function nextUtcMidnight(now: number) {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
}
