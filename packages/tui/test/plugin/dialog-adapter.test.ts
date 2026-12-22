import { expect, test } from "bun:test"
import { pluginDialog } from "../../src/plugin/dialog-adapter"
import type { DialogContext } from "../../src/ui/dialog"

test("keeps terminal-picker internal and exposes its large width to plugins", () => {
  const dialog = {
    size: "terminal-picker" as DialogContext["size"],
    stack: [{ element: null }],
    replace() {},
    clear() {
      this.stack = []
    },
    setSize(size: DialogContext["size"]) {
      this.size = size
    },
  }
  const publicDialog = pluginDialog(dialog)
  expect(publicDialog.size).toBe("large")
  expect(dialog.size).toBe("terminal-picker")
  expect(publicDialog.open).toBe(true)
  expect(publicDialog.depth).toBe(1)
  publicDialog.setSize("xlarge")
  expect(publicDialog.size).toBe("xlarge")
  expect(dialog.size).toBe("xlarge")
  publicDialog.clear()
  expect(publicDialog.open).toBe(false)
  expect(publicDialog.depth).toBe(0)
})
