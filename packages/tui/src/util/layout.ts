import type { BaseRenderable, BoxRenderable } from "@opentui/core"

export const SESSION_SIDEBAR_WIDTH = 42
export const SESSION_WIDE_THRESHOLD = 120
export const SESSION_CENTER_PROMPT_THRESHOLD = 132
export const SESSION_PROMPT_MAX_WIDTH = 96

export function resolveSessionLayout(input: {
  terminalWidth: number
  sidebarVisible: boolean
  promptMaxWidth?: number | "auto"
  messageMaxWidth?: number | "auto"
}) {
  const wide = input.terminalWidth > SESSION_WIDE_THRESHOLD
  const dockedSidebar = input.sidebarVisible && wide
  const paneWidth = Math.max(20, input.terminalWidth - (dockedSidebar ? SESSION_SIDEBAR_WIDTH : 0))
  const contentWidth = Math.max(20, paneWidth - 4)
  const codexLayout = wide
  const centerPrompt =
    typeof input.promptMaxWidth === "number" ||
    input.promptMaxWidth === "auto" ||
    paneWidth > SESSION_CENTER_PROMPT_THRESHOLD
  const promptCap =
    input.promptMaxWidth === "auto"
      ? Math.max(80, Math.floor(paneWidth * 0.6))
      : typeof input.promptMaxWidth === "number"
        ? input.promptMaxWidth
        : centerPrompt
          ? SESSION_PROMPT_MAX_WIDTH
          : contentWidth
  const promptMaxWidth = Math.min(contentWidth, promptCap)
  const defaultUserWidth = Math.max(48, Math.min(90, Math.floor(contentWidth * 0.7)))
  const userCap = typeof input.messageMaxWidth === "number" ? input.messageMaxWidth : defaultUserWidth
  const assistantWidth =
    codexLayout && typeof input.messageMaxWidth === "number"
      ? Math.min(contentWidth, input.messageMaxWidth)
      : undefined
  return {
    wide,
    dockedSidebar,
    paneWidth,
    contentWidth,
    codexLayout,
    centerPrompt,
    promptMaxWidth,
    userWidth: codexLayout ? Math.min(contentWidth, userCap) : contentWidth,
    assistantWidth,
  }
}

const previousByParent = new WeakMap<
  BaseRenderable,
  { frameID: number; previous: WeakMap<BaseRenderable, BaseRenderable | undefined> }
>()

// The pre-wrap handler per element, so a repeated setup replaces the first
// wrapper instead of wrapping it again and stacking the callbacks (#379
// review). Only the very first pre-wrap handler is ever chained.
const originalByElement = new WeakMap<BoxRenderable, (() => void) | undefined>()

export function setPreLayoutSiblingMargin(el: BoxRenderable, margin: (previous?: BaseRenderable) => number) {
  // Run before Yoga layout so scroll geometry matches the rendered frame.
  // Chain any handler the renderable (or a Renderable subclass) already has
  // instead of clobbering it (#379); since 0.6.x the onLifecyclePass setter
  // registers the pass even when this ref runs after insertion.
  const original = originalByElement.has(el) ? originalByElement.get(el) : el.onLifecyclePass?.bind(el)
  originalByElement.set(el, original)
  el.onLifecyclePass = () => {
    original?.()
    const parent = el.parent
    if (!parent) return
    const cached = previousByParent.get(parent)
    const previous = cached?.frameID === el.ctx.frameId ? cached.previous : previousSiblings(parent, el.ctx.frameId)
    const value = margin(previous.get(el))
    if (el.marginTop !== value) el.marginTop = value
  }
}

function previousSiblings(parent: BaseRenderable, frameID: number) {
  const previous = new WeakMap<BaseRenderable, BaseRenderable | undefined>()
  parent.getChildren().forEach((child, index, children) => previous.set(child, children[index - 1]))
  previousByParent.set(parent, { frameID, previous })
  return previous
}
