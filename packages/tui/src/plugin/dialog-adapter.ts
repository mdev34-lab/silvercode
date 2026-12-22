import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { DialogContext } from "../ui/dialog"

export function pluginDialog(
  dialog: Pick<DialogContext, "replace" | "clear" | "setSize" | "size" | "stack">,
): TuiPluginApi["ui"]["dialog"] {
  return {
    replace(render, onClose) {
      dialog.replace(render, onClose)
    },
    clear() {
      dialog.clear()
    },
    setSize(size) {
      dialog.setSize(size)
    },
    get size() {
      const size = dialog.size
      // The internal picker uses the large width with its own adaptive padding.
      return size === "terminal-picker" ? "large" : size
    },
    get depth() {
      return dialog.stack.length
    },
    get open() {
      return dialog.stack.length > 0
    },
  }
}
