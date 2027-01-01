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
  // No daily marker and no retry hint: a budget refusal we cannot date, so the floor.
  expect(FreeModeCooldown.forResponse({ status: 429, body: credits, now })).toBe(FreeModeCooldown.QUOTA_MIN_MS)
})

test("a quota refusal late in the day still holds for a usable floor", () => {
  const late = Date.UTC(2026, 11, 30, 23, 59, 0)
  expect(FreeModeCooldown.forResponse({ status: 429, body: "daily limit reached", now: late })).toBe(
    FreeModeCooldown.QUOTA_MIN_MS,
  )
})

test("a 5xx reporting a spent allowance holds for the floor when it names no window", () => {
  const body = JSON.stringify({ error: { message: "insufficient quota for this account" } })
  expect(FreeModeCooldown.forResponse({ status: 503, body, now })).toBe(FreeModeCooldown.QUOTA_MIN_MS)
})

test("a daily allowance still holds to the window even when a short retry-after is present", () => {
  const body = JSON.stringify({ error: { message: "free-models-per-day exceeded" } })
  // A provider naming seconds does not describe a spent day, but this body names the
  // day itself, so the hold is the window. The short hint is not a daily reset.
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: "60", body, now })).toBe(60_000)
})

test("quota wording with only a short retry-after is treated as transient", () => {
  const body = JSON.stringify({ error: { message: "rate limit: quota exceeded, retry in 20s" } })
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: "20", body, now })).toBe(20_000)
})

test("retry-after in HTTP-date form is honored", () => {
  const until = new Date(now + 120_000).toUTCString()
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: until, now })).toBeGreaterThan(60_000)
  expect(FreeModeCooldown.forResponse({ status: 429, retryAfter: until, now })).toBeLessThanOrEqual(121_000)
})

test("the refusal body read is bounded and leaves the response body intact", async () => {
  const response = new Response("x".repeat(50_000))
  const text = await FreeModeCooldown.readBody(response)
  expect(text.length).toBeLessThanOrEqual(FreeModeCooldown.BODY_LIMIT)
  expect((await response.text()).length).toBe(50_000)
})
