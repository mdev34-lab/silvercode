import { expect, test } from "bun:test"
import { helpShortcutEnabled } from "../src/util/help-shortcut"

test("a focused prompt keeps the question mark for typing", () => {
  // ABNT2: "?" is Shift on its own key next to Right Shift. With an empty prompt
  // the old guard opened help, so a leading "?" could never be typed.
  expect(helpShortcutEnabled({ focused: true })).toBe(false)
})

test("help opens from the keyboard when nothing can be typed", () => {
  expect(helpShortcutEnabled({ focused: false })).toBe(true)
  expect(helpShortcutEnabled(undefined)).toBe(true)
})
