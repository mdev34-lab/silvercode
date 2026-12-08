import { Locale } from "./locale"

function readFinite(input: object, key: string) {
  const value = Reflect.get(input, key)
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return value
}

export function formatGenerationMetricParts(input: object) {
  const tokensPerSecond = readFinite(input, "tokensPerSecond")
  const ttft = readFinite(input, "ttft")
  return {
    tokensPerSecond: tokensPerSecond !== undefined && tokensPerSecond > 0 ? tokensPerSecond.toFixed(1) : undefined,
    ttft: ttft !== undefined && ttft >= 0 ? Locale.duration(Math.round(ttft)) : undefined,
  }
}

export function formatGenerationMetrics(input: object) {
  const metrics = formatGenerationMetricParts(input)
  return [metrics.tokensPerSecond && `${metrics.tokensPerSecond} tok/s`, metrics.ttft && `TTFT ${metrics.ttft}`]
    .filter(Boolean)
    .join(" · ")
}
