import { expect, test } from "bun:test"
import { pluginDialog } from "../../src/plugin/dialog-adapter"
import type { DialogContext } from "../../src/ui/dialog"

test("keeps terminal-picker internal and exposes its large width to plugins", () => {
  const dialog = {
    size: "terminal-picker" as DialogContext["size"],
    stack: [{ element: null }] as DialogContext["stack"],
    replace(render: Parameters<DialogContext["replace"]>[0], onClose?: () => void) {
      this.stack = [{ element: render(), onClose }]
    },
    clear() {
      for (const item of this.stack) item.onClose?.()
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
  let closed = false
  publicDialog.replace(
    () => "plugin",
    () => {
      closed = true
    },
  )
  expect(dialog.stack[0]?.element).toBe("plugin")
  publicDialog.clear()
  expect(closed).toBe(true)
  expect(publicDialog.open).toBe(false)
  expect(publicDialog.depth).toBe(0)
})
