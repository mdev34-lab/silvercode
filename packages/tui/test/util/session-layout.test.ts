import { describe, expect, test } from "bun:test"
import { resolveSessionLayout } from "../../src/util/layout"

describe("resolveSessionLayout", () => {
  test("disables Codex alignment on narrow terminals and uses full content width", () => {
    expect(resolveSessionLayout({ terminalWidth: 100, sidebarVisible: false })).toEqual({
      wide: false,
      dockedSidebar: false,
      paneWidth: 100,
      contentWidth: 96,
      codexLayout: false,
      centerPrompt: false,
      promptMaxWidth: 96,
      userWidth: 96,
      assistantWidth: undefined,
    })
  })

  test("fills pane width for prompt when docked sidebar narrows it, and centers prompt when wide", () => {
    const withSidebar = resolveSessionLayout({ terminalWidth: 160, sidebarVisible: true })
    expect(withSidebar).toEqual({
      wide: true,
      dockedSidebar: true,
      paneWidth: 118,
      contentWidth: 114,
      codexLayout: true,
      centerPrompt: false,
      promptMaxWidth: 114,
      userWidth: 79,
      assistantWidth: undefined,
    })

    const withoutSidebar = resolveSessionLayout({ terminalWidth: 160, sidebarVisible: false })
    expect(withoutSidebar).toEqual({
      wide: true,
      dockedSidebar: false,
      paneWidth: 160,
      contentWidth: 156,
      codexLayout: true,
      centerPrompt: true,
      promptMaxWidth: 96,
      userWidth: 90,
      assistantWidth: undefined,
    })
  })

  test("keeps prompt centered on ultra-wide terminals even with the sidebar open while assistant stays unconstrained", () => {
    const ultraWide = resolveSessionLayout({ terminalWidth: 210, sidebarVisible: true })
    expect(ultraWide.paneWidth).toBe(168)
    expect(ultraWide.contentWidth).toBe(164)
    expect(ultraWide.centerPrompt).toBe(true)
    expect(ultraWide.promptMaxWidth).toBe(96)
    expect(ultraWide.userWidth).toBe(90)
    expect(ultraWide.assistantWidth).toBeUndefined()
  })

  test("supports configured session max_width, auto scaling, and message_max_width", () => {
    const fixed = resolveSessionLayout({
      terminalWidth: 180,
      sidebarVisible: false,
      promptMaxWidth: 104,
      messageMaxWidth: 80,
    })
    expect(fixed.promptMaxWidth).toBe(104)
    expect(fixed.userWidth).toBe(80)
    expect(fixed.assistantWidth).toBe(80)

    const autoPrompt = resolveSessionLayout({
      terminalWidth: 220,
      sidebarVisible: false,
      promptMaxWidth: "auto",
    })
    expect(autoPrompt.promptMaxWidth).toBe(132)

    const autoWithSidebar = resolveSessionLayout({
      terminalWidth: 220,
      sidebarVisible: true,
      promptMaxWidth: "auto",
    })
    expect(autoWithSidebar.promptMaxWidth).toBe(106)
  })
})
