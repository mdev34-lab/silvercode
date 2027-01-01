export const WINDOW_MS = 14 * 24 * 60 * 60_000
export const MAX_PER_ROUTE = 60
const MIN_EVIDENCE = 5

export type Observation = {
  at: number
  ttft?: number
  tokensPerSecond?: number
  outcome: "success" | "timeout" | "error" | "unknown"
  // Undefined means the turn did not provide an attributable review outcome.
  rework?: boolean
  friction?: boolean
}

export type Candidate = {
  id: string
  observations: Observation[]
  pinned?: boolean
  cooldownUntil?: number
}

function median(values: number[]) {
  if (!values.length) return undefined
  const sorted = [...values].sort((left, right) => left - right)
  const center = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[center] : (sorted[center - 1]! + sorted[center]!) / 2
}

export function summarize(observations: Observation[], now: number) {
  const values = observations
    .filter((item) => item.at >= now - WINDOW_MS && item.at <= now)
    .sort((left, right) => right.at - left.at)
    .slice(0, MAX_PER_ROUTE)
  const ttft = values.flatMap((item) =>
    typeof item.ttft === "number" && Number.isFinite(item.ttft) && item.ttft >= 0 ? [item.ttft] : [],
  )
  const speed = values.flatMap((item) =>
    typeof item.tokensPerSecond === "number" && Number.isFinite(item.tokensPerSecond) && item.tokensPerSecond > 0
      ? [item.tokensPerSecond]
      : [],
  )
  const success = values.filter((item) => item.outcome === "success").length
  const timeout = values.filter((item) => item.outcome === "timeout").length
  const error = values.filter((item) => item.outcome === "error").length
  const reviewed = values.filter((item) => item.rework !== undefined).length
  const rework = values.filter((item) => item.rework === true).length
  const feedback = values.filter((item) => item.friction !== undefined).length
  const friction = values.filter((item) => item.friction === true).length
  return {
    feedback,
    friction,
    latest: ttft[0],
    median: median(ttft),
    samples: ttft.length,
    speed: median(speed),
    speedSamples: speed.length,
    success,
    timeout,
    error,
    reviewed,
    rework,
  }
}

type Summary = ReturnType<typeof summarize>

// Wilson 95% interval for observed binomial rates. Low count or overlapping
// intervals are inconclusive, so missing evidence does not secretly penalize.
function interval(count: number, total: number) {
  if (total < MIN_EVIDENCE) return
  const z = 1.96
  const proportion = count / total
  const scale = 1 + (z * z) / total
  const center = (proportion + (z * z) / (2 * total)) / scale
  const width = (z / scale) * Math.sqrt((proportion * (1 - proportion) + (z * z) / (4 * total)) / total)
  return { lo: center - width, hi: center + width }
}

function lowerBetter(leftBad: number, leftTotal: number, rightBad: number, rightTotal: number) {
  const left = interval(leftBad, leftTotal)
  const right = interval(rightBad, rightTotal)
  if (!left || !right || Math.max(leftBad, rightBad) < 2) return 0
  if (left.hi < right.lo) return 1
  if (right.hi < left.lo) return -1
  return 0
}

// Reliability first, then verified technical rework, then performance. Each
// head-to-head result casts a vote; sort the sum rather than using potentially
// non-transitive pairwise comparisons as a JavaScript sort comparator.
function compare(left: Summary, right: Summary) {
  const leftTotal = left.success + left.error + left.timeout
  const rightTotal = right.success + right.error + right.timeout
  const failure = lowerBetter(left.error + left.timeout, leftTotal, right.error + right.timeout, rightTotal)
  if (failure) return failure
  const timeouts = lowerBetter(left.timeout, leftTotal, right.timeout, rightTotal)
  if (timeouts) return timeouts
  const friction = lowerBetter(left.friction, left.feedback, right.friction, right.feedback)
  if (friction) return friction
  const rework = lowerBetter(left.rework, left.reviewed, right.rework, right.reviewed)
  if (rework) return rework
  const ttft =
    left.samples >= MIN_EVIDENCE &&
    right.samples >= MIN_EVIDENCE &&
    left.median !== undefined &&
    right.median !== undefined
      ? Math.sign(right.median - left.median)
      : 0
  const speed =
    left.speedSamples >= MIN_EVIDENCE &&
    right.speedSamples >= MIN_EVIDENCE &&
    left.speed !== undefined &&
    right.speed !== undefined
      ? Math.sign(left.speed - right.speed)
      : 0
  return Math.sign(ttft + speed)
}

export function rank<T extends Candidate>(candidates: T[], now: number) {
  const ranked = candidates.map((route) => ({ route, stats: summarize(route.observations, now), votes: 0 }))
  for (const [index, left] of ranked.entries()) {
    for (const right of ranked.slice(index + 1)) {
      const vote = compare(left.stats, right.stats)
      left.votes += vote
      right.votes -= vote
    }
  }
  return ranked.sort(
    (left, right) =>
      Number((left.route.cooldownUntil ?? 0) > now) - Number((right.route.cooldownUntil ?? 0) > now) ||
      Number(right.route.pinned === true) - Number(left.route.pinned === true) ||
      right.votes - left.votes,
  )
}

export * as FreeModeRanking from "./free-mode-ranking"
