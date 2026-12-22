import { expect, test } from "bun:test"
import { FreeModeRanking } from "../../src/provider/free-mode-ranking"

const now = 2 * FreeModeRanking.WINDOW_MS
function data(count: number, observation: Partial<FreeModeRanking.Observation> = {}) {
  return Array.from({ length: count }, (_, i) => ({
    at: now - i,
    outcome: "success" as const,
    ttft: 100,
    tokensPerSecond: 10,
    ...observation,
  }))
}

const candidate = (
  id: string,
  observations: FreeModeRanking.Observation[],
  extras: Partial<FreeModeRanking.Candidate> = {},
) => ({ id, observations, ...extras })
const winner = (left: FreeModeRanking.Candidate, right: FreeModeRanking.Candidate) =>
  FreeModeRanking.rank([left, right], now)[0]?.route.id

test("uses TTFT and generation speed independently", () => {
  const baseline = candidate("base", data(30))
  expect(winner(baseline, candidate("latency", data(30, { ttft: 80 })))).toBe("latency")
  expect(winner(baseline, candidate("speed", data(30, { tokensPerSecond: 12 })))).toBe("speed")
})

test("reliability and attributable technical rework beat faster generation", () => {
  const fast = { ttft: 50, tokensPerSecond: 20 }
  expect(winner(candidate("fast", data(40, { ...fast, outcome: "error" })), candidate("steady", data(40)))).toBe(
    "steady",
  )
  expect(winner(candidate("fast", data(40, { ...fast, outcome: "timeout" })), candidate("steady", data(40)))).toBe(
    "steady",
  )
  expect(
    winner(candidate("fast", data(40, { ...fast, rework: true })), candidate("clean", data(40, { rework: false }))),
  ).toBe("clean")
  expect(
    winner(
      candidate("fast", data(40, { ...fast, friction: true })),
      candidate("better", data(40, { friction: false })),
    ),
  ).toBe("better")
})

test("missing, old and isolated data are neutral; cooldown is a separate availability decision", () => {
  const unobserved = candidate("unobserved", [])
  const legacy = candidate("legacy", data(30, { at: now - FreeModeRanking.WINDOW_MS - 1, outcome: "error" }))
  const one = candidate("one", data(1, { outcome: "timeout" }))
  expect(winner(legacy, unobserved)).toBe("legacy")
  expect(winner(one, unobserved)).toBe("one")
  expect(winner(one, candidate("recent", [], { pinned: true }))).toBe("recent")
  expect(winner({ ...one, pinned: true, cooldownUntil: now + 1 }, unobserved)).toBe("unobserved")
  expect(FreeModeRanking.summarize(data(3), now).samples).toBe(3)
})
