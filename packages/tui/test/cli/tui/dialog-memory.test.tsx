/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup, onMount } from "solid-js"
import { DialogMemory, type MemoryLoader } from "../../../src/component/dialog-memory"
import { TuiConfigProvider } from "../../../src/config"
import { KVProvider } from "../../../src/context/kv"
import { ThemeProvider } from "../../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/keymap"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { tmpdir } from "../../fixture/fixture"
import { waitFor } from "../../fixture/frame"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

test("memory drawer requests the next page and restores the filtered row on Back", async () => {
  await using tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")
  const target = { project: "proj_memory", directory: tmp.path }
  const rows = Array.from({ length: 63 }, (_, i) => ({
    id: `record-${i}`,
    topic: `Quartz memory ${String(i).padStart(2, "0")}`,
    category: "preference",
    scope: "project",
    status: "confirmed",
    content: `Full fixture content ${i}`,
    updated_at: i,
    uses: 0,
  }))
  const calls: Parameters<MemoryLoader>[0][] = []
  const load: MemoryLoader = async (input) => {
    calls.push(input)
    await Bun.sleep(5)
    if (input.id) {
      const record = rows.find((row) => row.id === input.id)
      return { entries: [], more: false, detail: record ? { record, revisions: [] } : undefined }
    }
    const filtered = rows.filter((row) => row.topic.toLowerCase().includes(input.query?.toLowerCase() ?? ""))
    const offset = (input.page ?? 0) * 60
    return { entries: filtered.slice(offset, offset + 60), more: filtered.length > offset + 60 }
  }
  function Open() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogMemory target={target} load={load} />))
    return null
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig({})
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts directory={tmp.path} paths={{ state, home: tmp.path }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <TuiConfigProvider config={config}>
            <KVProvider>
              <ThemeProvider mode="dark">
                <ToastProvider>
                  <DialogProvider>
                    <Open />
                  </DialogProvider>
                </ToastProvider>
              </ThemeProvider>
            </KVProvider>
          </TuiConfigProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }
  const app = await testRender(() => <Harness />, { width: 112, height: 40, kittyKeyboard: true })
  const see = (text: string) =>
    waitFor(
      app,
      () => {
        const frame = app.captureCharFrame()
        return frame.includes(text) ? frame : undefined
      },
      200,
      `missing ${text}`,
    )
  const click = async (text: string) => {
    const rows = (await see(text)).split("\n")
    const y = rows.findIndex((row) => row.includes(text))
    await app.mockMouse.click(rows[y].indexOf(text) + 1, y)
  }
  try {
    await see("Quartz memory 00")
    await app.mockInput.typeText("Quartz")
    await waitFor(
      app,
      () => (calls.some((call) => call.query === "Quartz") ? true : undefined),
      200,
      "filter request not sent",
    )
    await click("Project + profile")
    await see("Project only")
    await click("Most used")
    await see("Recently updated")
    await see("Next")
    app.mockInput.pressArrow("right", { ctrl: true })
    await see("Quartz memory 61")
    expect(calls.at(-1)).toMatchObject({ ...target, page: 1, query: "Quartz", scope: "project", recent: true })
    await click("Quartz memory 61")
    await see("Full fixture content 61")
    app.mockInput.pressArrow("left")
    await see("Project only")
    const restored = await see("Quartz memory 61")
    expect(restored).toContain("Quartz")
    expect(restored).toContain("Project only")
    expect(restored).toContain("Recently updated")
    await see("Full fixture content 61")
    expect(calls.at(-1)).toMatchObject({ ...target, page: 1, query: "Quartz", scope: "project", recent: true })
    app.mockInput.pressEnter()
    await see("Memory details")
    await see("Full fixture content 61")
  } finally {
    app.renderer.destroy()
  }
})
