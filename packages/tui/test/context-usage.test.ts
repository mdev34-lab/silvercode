import { expect, test } from "bun:test"
import { COMPACTION_HINT_PERCENT, compactionHint } from "../src/util/context-usage"

test("no hint without a measured percentage", () => {
  expect(compactionHint(undefined)).toBeUndefined()
})

test("no hint below the threshold", () => {
  expect(compactionHint(COMPACTION_HINT_PERCENT - 1)).toBeUndefined()
})

test("one muted line from the threshold up", () => {
  expect(compactionHint(COMPACTION_HINT_PERCENT)).toBe(`Context ${COMPACTION_HINT_PERCENT}% · /compact`)
  expect(compactionHint(92)).toBe("Context 92% · /compact")
})
