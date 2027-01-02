import { expect, test } from "bun:test"
import PROMPT_DEFAULT from "../../src/session/prompt/default.txt"

test("the default prompt tells the model it runs on the user's machine", () => {
  // The default prompt is what every model without a dedicated one receives (nemotron among
  // them). Without this line a weak model answers laptop problems as if it were in a sandbox
  // and describes the steps instead of running them.
  expect(PROMPT_DEFAULT).toContain("not in a sandbox")
  expect(PROMPT_DEFAULT).toContain("do it instead of describing the steps")
})
