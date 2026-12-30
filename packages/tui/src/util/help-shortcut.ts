/**
 * Whether the bare "?" shortcut may open the help dialog.
 *
 * A focused prompt always owns its keys: "?" is an ordinary character on every
 * layout, and on ABNT2 it sits on its own key next to Right Shift, so stealing
 * it made a leading question mark impossible to type. Help opens only when
 * nothing can be typed into the prompt; inside the prompt it is `/help`.
 */
export function helpShortcutEnabled(prompt: { focused: boolean } | undefined) {
  return !prompt?.focused
}
