/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { BoxRenderable, DiffRenderable, ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup } from "solid-js"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { AssistantMessage, Message, Part, TextPart, ToolPart } from "@opencode-ai/sdk/v2"
import { tmpdir } from "../../fixture/fixture"
import { captureFrame, waitFor } from "../../fixture/frame"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "../../fixture/tui-sdk"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { TuiConfigProvider } from "../../../src/config"
import { ArgsProvider } from "../../../src/context/args"
import { ClipboardProvider } from "../../../src/context/clipboard"
import { DataProvider } from "../../../src/context/data"
import { EditorContextProvider } from "../../../src/context/editor"
import { EpilogueProvider } from "../../../src/context/epilogue"
import { ExitProvider } from "../../../src/context/exit"
import { KVProvider } from "../../../src/context/kv"
import { LocalProvider } from "../../../src/context/local"
import { LocationProvider } from "../../../src/context/location"
import { PermissionProvider } from "../../../src/context/permission"
import { ProjectProvider } from "../../../src/context/project"
import { PromptRefProvider } from "../../../src/context/prompt"
import { RouteProvider } from "../../../src/context/route"
import { SDKProvider } from "../../../src/context/sdk"
import { SyncProvider } from "../../../src/context/sync"
import { ThemeProvider, useTheme } from "../../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap, useCommandSlashes } from "../../../src/keymap"
import { createPluginRuntime, PluginRuntimeProvider, usePluginRuntime } from "../../../src/plugin/runtime"
import { FrecencyProvider } from "../../../src/prompt/frecency"
import { PromptHistoryProvider } from "../../../src/prompt/history"
import { PromptStashProvider } from "../../../src/prompt/stash"
import { Session } from "../../../src/routes/session"
import { SIDEBAR_ID } from "../../../src/routes/session/sidebar"
import { DialogProvider } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"

const SESSION_ID = "ses_codex_layout"
const USER_MSG_ID = "msg_user_codex"
const ASST_MSG_ID = "msg_asst_codex"
const BASE = 1_700_000_000_000

const SAMPLE_DIFF = [
  "--- a/src/layout.ts",
  "+++ b/src/layout.ts",
  "@@ -1,3 +1,4 @@",
  " export function width(total: number) {",
  "-  return total",
  "+  return Math.min(total, 96)",
  "+}",
].join("\n")

type Setup = Awaited<ReturnType<typeof testRender>>
const setups: { app: Setup; dispose: () => Promise<void> }[] = []

afterEach(async () => {
  for (const setup of setups.splice(0)) {
    setup.app.renderer.destroy()
    await setup.dispose()
  }
})

function walk(root: Renderable): Renderable[] {
  const out: Renderable[] = [root]
  for (const child of root.getChildren()) out.push(...walk(child))
  return out
}

function find(app: Setup, id: string) {
  return app.renderer.root.findDescendantById(id)
}

function messagesPayload(): { info: Message; parts: Part[] }[] {
  const user: Message = {
    id: USER_MSG_ID,
    sessionID: SESSION_ID,
    role: "user",
    time: { created: BASE },
    agent: "work",
    model: { providerID: "test", modelID: "model" },
  }
  const userPart: TextPart = {
    id: "prt_user_codex",
    sessionID: SESSION_ID,
    messageID: USER_MSG_ID,
    type: "text",
    text: "Please add /sidebar and switch the session layout to Codex style with user messages on the right, full-width assistant prose, and a centered composer.",
  }

  const assistant: AssistantMessage = {
    id: ASST_MSG_ID,
    sessionID: SESSION_ID,
    role: "assistant",
    time: { created: BASE + 1000, completed: BASE + 3000 },
    parentID: USER_MSG_ID,
    modelID: "model",
    providerID: "test",
    mode: "work",
    agent: "work",
    path: { cwd: directory, root: directory },
    cost: 0,
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: "stop",
  }
  const editPart: ToolPart = {
    id: "prt_asst_edit",
    sessionID: SESSION_ID,
    messageID: ASST_MSG_ID,
    type: "tool",
    callID: "call_edit",
    tool: "edit",
    state: {
      status: "completed",
      input: { filePath: "src/layout.ts", oldString: "return total", newString: "return Math.min(total, 96)" },
      output: "Edited src/layout.ts",
      title: "Edit src/layout.ts",
      metadata: { diff: SAMPLE_DIFF },
      time: { start: BASE + 1200, end: BASE + 1800 },
    },
  }
  const assistantText: TextPart = {
    id: "prt_asst_text",
    sessionID: SESSION_ID,
    messageID: ASST_MSG_ID,
    type: "text",
    text: "Here is a comprehensive explanation of the updated Codex-style session layout that spans cleanly across the entire available message field from left to right without any artificial horizontal constriction on wide terminals.",
  }

  return [
    { info: user, parts: [userPart] },
    { info: assistant, parts: [editPart, assistantText] },
  ]
}

async function mountCodexSession(options: {
  width: number
  height?: number
  kv?: Record<string, unknown>
  config?: Parameters<typeof createTuiResolvedConfig>[0]
}) {
  const tmp = await tmpdir()
  const kvPath = `${tmp.path}/kv.json`
  await Bun.write(kvPath, JSON.stringify(options.kv ?? {}))

  const events = createEventSource()
  const calls = createFetch((url) => {
    if (url.pathname === `/session/${SESSION_ID}`) {
      return json({
        id: SESSION_ID,
        slug: "codex-layout",
        title: "Codex layout",
        projectID: "proj_test",
        version: "0.0.0-test",
        directory,
        time: { created: 0, updated: 0 },
      })
    }
    if (url.pathname === `/session/${SESSION_ID}/message`) return json(messagesPayload())
    if (url.pathname === `/session/${SESSION_ID}/todo`) return json([])
    if (url.pathname === `/session/${SESSION_ID}/diff`) return json([])
    return undefined
  }, events)

  const config = createTuiResolvedConfig(options.config ?? {})
  let slashes: ReturnType<typeof useCommandSlashes> | undefined

  function Capture() {
    const renderer = useRenderer()
    const pluginRuntime = usePluginRuntime()
    const theme = useTheme()
    const slots = pluginRuntime.setupSlots({ renderer, theme: theme.theme } as unknown as TuiPluginApi)
    onCleanup(() => slots.dispose())
    slashes = useCommandSlashes()
    return null
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const off = registerOpencodeKeymap(keymap, renderer, config)
    onCleanup(off)

    return (
      <ClipboardProvider>
        <OpencodeKeymapProvider keymap={keymap}>
          <ToastProvider>
            <RouteProvider initialRoute={{ type: "session", sessionID: SESSION_ID }}>
              <TuiConfigProvider config={config}>
                <PluginRuntimeProvider value={createPluginRuntime()}>
                  <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                    <PermissionProvider>
                      <ProjectProvider>
                        <LocationProvider>
                          <EditorContextProvider>
                            <ExitProvider exit={() => {}}>
                              <EpilogueProvider set={() => {}}>
                                <SyncProvider>
                                  <DataProvider>
                                    <ThemeProvider mode="dark">
                                      <Capture />
                                      <LocalProvider>
                                        <PromptStashProvider>
                                          <DialogProvider>
                                            <FrecencyProvider>
                                              <PromptHistoryProvider>
                                                <PromptRefProvider>
                                                  <Session />
                                                </PromptRefProvider>
                                              </PromptHistoryProvider>
                                            </FrecencyProvider>
                                          </DialogProvider>
                                        </PromptStashProvider>
                                      </LocalProvider>
                                    </ThemeProvider>
                                  </DataProvider>
                                </SyncProvider>
                              </EpilogueProvider>
                            </ExitProvider>
                          </EditorContextProvider>
                        </LocationProvider>
                      </ProjectProvider>
                    </PermissionProvider>
                  </SDKProvider>
                </PluginRuntimeProvider>
              </TuiConfigProvider>
            </RouteProvider>
          </ToastProvider>
        </OpencodeKeymapProvider>
      </ClipboardProvider>
    )
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={directory} paths={{ home: "/tmp", state: tmp.path, worktree: directory }}>
        <ArgsProvider>
          <KVProvider>
            <Harness />
          </KVProvider>
        </ArgsProvider>
      </TestTuiContexts>
    ),
    { width: options.width, height: options.height ?? 44 },
  )
  setups.push({ app, dispose: async () => await tmp[Symbol.asyncDispose]() })

  await waitFor(app, () =>
    find(app, USER_MSG_ID) &&
    slashes &&
    slashes().length > 0 &&
    app.captureCharFrame().includes("commands")
      ? true
      : undefined,
  )
  return { app, kvPath, slashes: slashes! }
}

function findPromptAnchor(app: Setup) {
  const scroll = walk(app.renderer.root).find(
    (node): node is ScrollBoxRenderable =>
      node instanceof ScrollBoxRenderable && node.findDescendantById(USER_MSG_ID) !== undefined,
  )
  if (!scroll?.parent) throw new Error("scrollbox not found")
  const promptRow = scroll.parent
    .getChildren()
    .find(
      (child): child is BoxRenderable =>
        child !== scroll && child instanceof BoxRenderable && child.screenY >= scroll.screenY + scroll.height,
    )
  const wrapper = promptRow?.getChildren().find((child): child is BoxRenderable => child instanceof BoxRenderable)
  if (!wrapper) throw new Error("prompt wrapper not found")
  return wrapper
}

async function waitForKvSidebar(app: Setup, kvPath: string, expected: string) {
  return waitFor(app, () => {
    if (!existsSync(kvPath)) return undefined
    const raw = readFileSync(kvPath, "utf8").trim()
    if (!raw) return undefined
    const parsed = JSON.parse(raw)
    return parsed.sidebar === expected ? parsed : undefined
  })
}

describe("codex session layout and /sidebar command", () => {
  test("toggles docked sidebar via /sidebar, persists KV state, and adapts prompt centering by pane width", async () => {
    const { app, kvPath, slashes } = await mountCodexSession({ width: 160 })

    // Docked sidebar leaves 118 cols (<= 132), so the prompt fills the full 114-col pane cleanly.
    const sidebar = await waitFor(app, () => find(app, SIDEBAR_ID))
    expect(sidebar.width).toBe(42)
    const dockedPrompt = findPromptAnchor(app)
    expect(dockedPrompt.width).toBe(114)
    expect(dockedPrompt.screenX).toBe(44)

    const toggle = slashes().find((entry) => entry.display === "/sidebar")
    expect(toggle?.description).toBe("Hide sidebar")

    // Invoke /sidebar to hide it; remaining 160-col pane centers the prompt at 96 cols.
    toggle?.onSelect()
    await waitFor(app, () => (find(app, SIDEBAR_ID) ? undefined : true))
    expect(slashes().find((entry) => entry.display === "/sidebar")?.description).toBe("Show sidebar")

    const persistedHidden = await waitForKvSidebar(app, kvPath, "hide")
    expect(persistedHidden.sidebar).toBe("hide")

    const centeredPrompt = findPromptAnchor(app)
    expect(centeredPrompt.width).toBe(96)
    expect(centeredPrompt.screenX).toBe(32)

    const scroll = walk(app.renderer.root).find(
      (node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable,
    )!
    expect(scroll.width).toBe(156)
    expect(scroll.screenX).toBe(2)

    // Invoke /sidebar again to restore it.
    slashes().find((entry) => entry.display === "/sidebar")?.onSelect()
    const restored = await waitFor(app, () => find(app, SIDEBAR_ID))
    expect(restored.width).toBe(42)
    const persistedRestored = await waitForKvSidebar(app, kvPath, "auto")
    expect(persistedRestored.sidebar).toBe("auto")
  })

  test("aligns user messages right with extra lean room while assistant prose and diffs span full pane width", async () => {
    const { app } = await mountCodexSession({ width: 160, kv: { sidebar: "hide" } })

    const userRow = find(app, USER_MSG_ID)!
    const userBubble = userRow.getChildren()[0] as BoxRenderable
    const diff = walk(app.renderer.root).find((node): node is DiffRenderable => node instanceof DiffRenderable)!
    const assistantText = walk(app.renderer.root).find(
      (node) => node instanceof BoxRenderable && node.getChildren().some((c) => c.constructor.name === "MarkdownRenderable"),
    ) as BoxRenderable

    // User bubble aligns right and expands up to 90 cols for extra leftward lean room.
    expect(userRow.width).toBe(156)
    expect(userBubble.width).toBeGreaterThan(76)
    expect(userBubble.width).toBeLessThanOrEqual(90)
    expect(userBubble.screenX + userBubble.width).toBe(userRow.screenX + userRow.width)

    // Assistant prose spans the entire message field left-to-right (unconstrained).
    expect(assistantText.screenX).toBe(2)
    expect(assistantText.width).toBe(156)

    // Diff block spans the full pane width in split view.
    expect(diff.view).toBe("split")
    expect(diff.screenX + diff.width).toBe(userRow.screenX + userRow.width)
    expect(diff.width).toBeGreaterThan(140)
  })

  test("keeps prompt centered inside ultra-wide pane even when sidebar is open", async () => {
    const { app } = await mountCodexSession({ width: 210 })

    const sidebar = await waitFor(app, () => find(app, SIDEBAR_ID))
    expect(sidebar.width).toBe(42)

    // Remaining pane is 210 - 42 = 168 (> 132 -> contentWidth 164). Prompt stays capped at 96 and centered.
    const promptAnchor = findPromptAnchor(app)
    expect(promptAnchor.width).toBe(96)
    expect(promptAnchor.screenX).toBe(44 + Math.floor((164 - 96) / 2))
  })

  test("respects tui.json session.max_width and session.message_max_width", async () => {
    const { app } = await mountCodexSession({
      width: 180,
      kv: { sidebar: "hide" },
      config: { session: { max_width: 104, message_max_width: 60 } },
    })

    const promptAnchor = findPromptAnchor(app)
    expect(promptAnchor.width).toBe(104)
    expect(promptAnchor.screenX).toBe(Math.floor((180 - 104) / 2))

    const userBubble = find(app, USER_MSG_ID)!.getChildren()[0] as BoxRenderable
    expect(userBubble.width).toBeLessThanOrEqual(60)

    const assistantText = walk(app.renderer.root).find(
      (node) => node instanceof BoxRenderable && node.getChildren().some((c) => c.constructor.name === "MarkdownRenderable"),
    ) as BoxRenderable
    expect(assistantText.width).toBeLessThanOrEqual(60)
  })

  test("aligns slash autocomplete popup directly above the centered prompt box", async () => {
    const { app } = await mountCodexSession({ width: 160, kv: { sidebar: "hide" } })
    const promptAnchor = findPromptAnchor(app)

    app.mockInput.typeText("/sid")
    await waitFor(app, () => (app.captureCharFrame().includes("Show sidebar") ? true : undefined))

    const frame = await captureFrame(app)
    const lineWithSidebar = frame.split("\n").find((line) => line.includes("/sidebar") && line.includes("Show sidebar"))!
    const firstNonSpace = lineWithSidebar.search(/\S/)
    expect(firstNonSpace).toBe(promptAnchor.screenX)
  })
})
