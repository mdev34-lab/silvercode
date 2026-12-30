import { expect, test } from "bun:test"
import { FreeModeCooldown } from "../../src/provider/free-mode-cooldown"

const now = Date.UTC(2026, 11, 30, 15, 0, 0)

test("a refusal that is not a rate limit or server error does not cool the route down", () => {
  expect(FreeModeCooldown.forResponse({ status: 200, now })).toBe(0)
  expect(FreeModeCooldown.forResponse({ status: 400, now })).toBe(0)
})

test("a transient rate limit cools the route down for seconds, not until tomorrow", () => {
  expect(FreeModeCooldown.forResponse({ status: 429, now })).toBe(FreeModeCooldown.TRANSIENT_MS)
  expect(FreeModeCooldown.forResponse({ status: 503, now })).toBe(FreeModeCooldown.TRANSIENT_MS)
})

test("retry-after is honored up to the transient cap", () => {
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: "120", now })).toBe(120_000)
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: "9999", now })).toBe(FreeModeCooldown.TRANSIENT_MAX_MS)
})

test("an exhausted daily quota keeps the route out of rotation until the window resets", () => {
  const body = JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-day" } })
  const wait = FreeModeCooldown.forResponse({ status: 429, body, now })
  expect(wait).toBe(Date.UTC(2026, 11, 31) - now)

  const credits = JSON.stringify({ error: { message: "insufficient credits for this model" } })
  expect(FreeModeCooldown.forResponse({ status: 429, body: credits, now })).toBe(Date.UTC(2026, 11, 31) - now)
})

test("a quota refusal late in the day still holds for a usable floor", () => {
  const late = Date.UTC(2026, 11, 30, 23, 59, 0)
  expect(FreeModeCooldown.forResponse({ status: 429, body: "daily limit reached", now: late })).toBe(
    FreeModeCooldown.QUOTA_MIN_MS,
  )
})

test("a server error body that mentions quota stays on the transient path", () => {
  expect(FreeModeCooldown.forResponse({ status: 500, body: "quota backend unavailable", now })).toBe(
    FreeModeCooldown.TRANSIENT_MS,
  )
})
