import { expect, test } from "bun:test"
import { FrustrationDetection } from "../../src/provider/frustration-detection"

test("reports local pattern IDs for directed English and Portuguese corrections", () => {
  expect(FrustrationDetection.detect("No, that's wrong. Please fix the switch.")).toEqual({
    patterns: ["en-correction"],
    attributed: true,
  })
  expect(FrustrationDetection.detect("Porra, não foi isso que pedi.")).toEqual({
    patterns: ["pt-emphasis", "pt-correction"],
    attributed: true,
  })
  expect(FrustrationDetection.detect("Your last answer was awful")).toEqual({
    patterns: ["en-emphasis"],
    attributed: true,
  })
})

test("keeps general frustration and code out of model attribution", () => {
  expect(FrustrationDetection.detect("My day was awful. Your answer was helpful.")).toEqual({
    patterns: ["en-emphasis"],
    attributed: false,
  })
  expect(FrustrationDetection.detect("Try again tomorrow")).toEqual({ patterns: ["en-correction"], attributed: false })
  expect(
    FrustrationDetection.detect("Você pode explicar? `Sua resposta é horrível`\n```txt\nno, that's wrong\n```\n> wtf"),
  ).toEqual({ patterns: [], attributed: false })
  expect(FrustrationDetection.detect('Search for "your code is awful" in the log')).toEqual({
    patterns: [],
    attributed: false,
  })
  expect(FrustrationDetection.hasProse("“your answer was awful”")).toBe(false)
})
