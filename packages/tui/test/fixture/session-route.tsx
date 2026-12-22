/** @jsxImportSource @opentui/solid */
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { captureFrame, captureSpans } from "./frame"
import { testRender, useRenderer } from "@opentui/solid"
import type { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { onCleanup, Show } from "solid-js"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import type { TuiPluginApi, TuiSlotPlugin } from "@opencode-ai/plugin/tui"
import type {
  AssistantMessage,
  Message,
  Part,
  PermissionRequest,
  Provider,
  Session as SessionInfo,
  SessionStatus,
  UserMessage,
} from "@opencode-ai/sdk/v2"
import { tmpdir } from "./fixture"
import { waitFor } from "./frame"
import { createTuiResolvedConfig } from "./tui-runtime"
import { createEventSource, createFetch, directory, json, type FetchRequest } from "./tui-sdk"
import { TestTuiContexts } from "./tui-environment"
import { createTuiAttention } from "../../src/attention"
import { TuiConfigProvider, useTuiConfig } from "../../src/config"
import { ArgsProvider } from "../../src/context/args"
import { ClipboardProvider, type ClipboardService } from "../../src/context/clipboard"
import { DataProvider } from "../../src/context/data"
import { EditorContextProvider } from "../../src/context/editor"
import { EpilogueProvider } from "../../src/context/epilogue"
import { useEvent } from "../../src/context/event"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider, useKV } from "../../src/context/kv"
import { LocalProvider } from "../../src/context/local"
import { LocationProvider } from "../../src/context/location"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider } from "../../src/context/project"
import { PromptRefProvider } from "../../src/context/prompt"
import { RouteProvider, useRoute } from "../../src/context/route"
import { SDKProvider, useSDK } from "../../src/context/sdk"
import { SessionTabsProvider, useSessionTabs } from "../../src/context/session-tabs"
import { SyncProvider, useSync } from "../../src/context/sync"
import type { TuiPaths } from "../../src/context/runtime"
import { ThemeProvider, useTheme } from "../../src/context/theme"
import SidebarContext from "../../src/feature-plugins/sidebar/context"
import SidebarFooter from "../../src/feature-plugins/sidebar/footer"
import {
  OpencodeKeymapProvider,
  registerOpencodeKeymap,
  useBindings,
  useOpencodeKeymap,
  type OpenTuiKeymap,
} from "../../src/keymap"
import { createTuiApiAdapters } from "../../src/plugin/adapters"
import { createTuiApi } from "../../src/plugin/api"
import { createPluginRuntime, PluginRuntimeProvider } from "../../src/plugin/runtime"
import { FrecencyProvider } from "../../src/prompt/frecency"
import { PromptHistoryProvider } from "../../src/prompt/history"
import { PromptStashProvider } from "../../src/prompt/stash"
import { Session } from "../../src/routes/session"
import { SessionTabsBar } from "../../src/component/session-tabs-bar"
import { CommandPaletteDialog } from "../../src/component/command-palette"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider, useToast } from "../../src/ui/toast"

// Mounts the real `<Session />` route inside the app's provider tree and mocks
// nothing but the HTTP boundary, so layout checks measure what users see
// (prompt, status line, sidebar, transcript) rather than isolated components.
// Shared by the #241 layout-state and thinking-theme regressions.

export const BASE = 1_700_000_000_000
export const PROVIDER_ID = "test-provider"
export const MODEL_ID = "test-model"

export type Setup = Awaited<ReturnType<typeof testRender>>

export function sessionInfo(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    slug: id,
    title: `Session ${id}`,
    projectID: "proj_test",
    version: "0.0.0-test",
    directory,
    time: { created: BASE, updated: BASE },
    ...overrides,
  }
}

export function userMessage(id: string, sessionID: string, overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    id,
    sessionID,
    role: "user",
    time: { created: BASE },
    agent: "build",
    model: { providerID: PROVIDER_ID, modelID: MODEL_ID },
    ...overrides,
  }
}

export function assistantMessage(
  id: string,
  sessionID: string,
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: BASE, completed: BASE + 5000 },
    parentID: "msg_user",
    modelID: MODEL_ID,
    providerID: PROVIDER_ID,
    mode: "build",
    agent: "build",
    path: { cwd: directory, root: directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  }
}

export function textPart(id: string, message: Message, text: string): Part {
  return { id, sessionID: message.sessionID, messageID: message.id, type: "text", text }
}

export function provider(context = 200_000): Provider {
  return {
    id: PROVIDER_ID,
    name: "TestProvider",
    source: "config",
    env: [],
    options: {},
    models: {
      [MODEL_ID]: {
        id: MODEL_ID,
        providerID: PROVIDER_ID,
        api: { id: MODEL_ID, url: "http://test", npm: "test" },
        name: "Test Model",
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 1, output: 1, cache: { read: 0, write: 0 } },
        limit: { context, output: 8_192 },
        status: "active",
        options: {},
        headers: {},
        release_date: "2026-01-01",
      },
    },
  }
}

export type MountOptions = {
  width: number
  height: number
  // The first session is the routed one.
  sessions: SessionInfo[]
  messages?: Record<string, { info: Message; parts: Part[] }[]>
  providers?: Provider[]
  status?: Record<string, SessionStatus>
  permissions?: Record<string, PermissionRequest[]>
  theme?: string
  kv?: Record<string, unknown>
  // Answers the writes a test drives (abort, prompt submit) before the fixture's
  // read-only routes. Anything still unaccounted for keeps throwing, so a stray
  // request fails the run instead of passing silently.
  respond?: (request: FetchRequest) => Response | Promise<Response> | undefined
  // Transcript export writes into `paths.cwd`; default is the sandbox path.
  paths?: Partial<TuiPaths>
  // Supplies pasted content and captures what copy/export hand to the clipboard.
  clipboard?: ClipboardService
  // How `x-next-cursor` names the next page. `offset` is an index into the
  // timeline and shifts when rows are deleted; `id` is the oldest row's id, the
  // stable form the server returns, and the only one that models pagination
  // while the timeline is being mutated.
  cursor?: "offset" | "id"
  // Renders the real session tab strip above the route, the way the app does.
  // The tab provider is always mounted (it owns no layout), so a test can read
  // the open tabs even without the strip.
  tabs?: boolean
}

const setups: { app: Setup; dispose: () => Promise<void> }[] = []

export async function disposeSessionRoutes() {
  for (const setup of setups.splice(0)) {
    setup.app.renderer.destroy()
    await setup.dispose()
  }
}

export async function mountSessionRoute(options: MountOptions) {
  const tmp = await tmpdir()
  // Every paged read this mount served, oldest row last. Tests use it to assert
  // that no page re-delivers a message the reader already has, which is what a
  // stable cursor buys and an offset cursor loses under deletion.
  const pages: { before: string | null; ids: string[] }[] = []
  await Bun.write(`${tmp.path}/kv.json`, JSON.stringify(options.kv ?? {}))

  const routed = options.sessions[0]
  const providers = options.providers ?? [provider()]
  const events = createEventSource()
  const calls = createFetch((url, request) => {
    const answered = options.respond?.(request)
    if (answered) return answered
    // The handlers below are read routes and must not answer writes: a PATCH or DELETE to
    // one of these paths has to fall through and throw as an unexpected request, not read
    // as a successful read. The single legitimate write every mount performs is the
    // local-context metadata sync, a PATCH of the session row, answered explicitly here;
    // tests answer their own writes through `respond`.
    if (request.method !== "GET") {
      const patched = options.sessions.find((item) => url.pathname === `/session/${item.id}`)
      if (request.method === "PATCH" && patched) return json(patched)
      return undefined
    }
    const session = options.sessions.find((item) => url.pathname === `/session/${item.id}`)
    if (session) return json(session)
    const messages = options.sessions.find((item) => url.pathname === `/session/${item.id}/message`)
    if (messages) {
      const rows = options.messages?.[messages.id] ?? []
      // Same page contract as the server: a `limit` answers the newest page in
      // ascending order and points at older rows through `x-next-cursor`,
      // while an omitted `limit` is the complete timeline (the endpoint pages
      // internally). Mounts of long sessions therefore see the real wire
      // behavior instead of an always-complete fixture.
      const limit = url.searchParams.get("limit")
      if (!limit) return json(rows)
      const before = url.searchParams.get("before")
      if (options.cursor === "id") {
        const found = before ? rows.findIndex((row) => row.info.id === before) : rows.length
        const end = found < 0 ? rows.length : found
        const start = Math.max(0, end - Number(limit))
        const next = start > 0 ? rows[start]?.info.id : undefined
        const page = rows.slice(start, end)
        pages.push({ before, ids: page.map((row) => row.info.id) })
        return json(page, next ? { headers: { "x-next-cursor": next } } : undefined)
      }
      const end = before ? Number(before) : rows.length
      const start = Math.max(0, end - Number(limit))
      const page = rows.slice(start, end)
      pages.push({ before, ids: page.map((row) => row.info.id) })
      return json(page, start > 0 ? { headers: { "x-next-cursor": String(start) } } : undefined)
    }
    if (/^\/session\/[^/]+\/(todo|diff)$/.test(url.pathname)) return json([])
    if (url.pathname === "/session") return json(options.sessions)
    if (url.pathname === "/session/status") return json(options.status ?? {})
    if (url.pathname === "/config/providers") return json({ providers, default: { [PROVIDER_ID]: MODEL_ID } })
    if (url.pathname === "/provider")
      return json({ all: providers, default: { [PROVIDER_ID]: MODEL_ID }, connected: [PROVIDER_ID] })
    if (url.pathname === "/agent" || url.pathname === "/api/agent") {
      const data = [{ name: "build", mode: "primary", description: "Build agent", permission: {}, options: {} }]
      if (url.pathname === "/agent") return json(data)
      return json({ location: { directory, project: { id: "proj_test", directory } }, data })
    }
    return undefined
  }, events)

  const config = createTuiResolvedConfig(options.theme ? { theme: options.theme } : {})
  const pluginRuntime = createPluginRuntime()
  let keymapRef: OpenTuiKeymap | undefined
  let syncRef: ReturnType<typeof useSync> | undefined
  let navigateRef: ReturnType<typeof useRoute>["navigate"] | undefined
  let routeRef: ReturnType<typeof useRoute> | undefined
  let tabsRef: ReturnType<typeof useSessionTabs> | undefined

  // The tab provider owns no layout, so it is mounted for every route. Tests
  // that drive tabs read the same API the tab strip and the route read.
  function Tabs() {
    tabsRef = useSessionTabs()
    return null
  }

  // Mirrors the plugin host (packages/opencode/src/plugin/tui/runtime.ts): slots
  // only render once the registry exists, and the builtin sidebar plugins own
  // the context bar and footer that the session sidebar displays.
  function Plugins() {
    const tuiConfig = useTuiConfig()
    const dialog = useDialog()
    useBindings(() => ({
      commands: [{ name: "agent.cycle", title: "Agent cycle", category: "Agent", hidden: true, run() {} }],
      bindings: tuiConfig.keybinds.get("agent.cycle"),
    }))
    useBindings(() => ({
      commands: [{
        name: "command.palette.show",
        title: "Commands",
        category: "System",
        run: () => dialog.replace(() => <CommandPaletteDialog />),
      }],
      bindings: tuiConfig.keybinds.get("command.palette.show"),
    }))
    const renderer = useRenderer()
    navigateRef = useRoute().navigate
    routeRef = useRoute()
    const adapters = createTuiApiAdapters({
      version: "0.0.0-test",
      tuiConfig,
      dialog: useDialog(),
      keymap: useOpencodeKeymap(),
      kv: useKV(),
      route: useRoute(),
      routes: pluginRuntime.routes,
      event: useEvent(),
      sdk: useSDK(),
      sync: useSync(),
      theme: useTheme(),
      toast: useToast(),
      renderer,
      attention: createTuiAttention({ renderer, config: tuiConfig, kv: useKV() }),
      Slot: pluginRuntime.Slot,
    })
    const host = pluginRuntime.setupSlots(createTuiApi(adapters))
    let count = 0
    const slots: TuiPluginApi["slots"] = {
      register(plugin: TuiSlotPlugin) {
        count += 1
        const id = `test:${count}`
        host.register({ ...plugin, id } as Parameters<typeof host.register>[0])
        return id
      },
    }
    const api = createTuiApi({ ...adapters, slots })
    const meta = { id: "test", source: "internal" } as never
    void SidebarContext.tui(api, undefined, meta)
    void SidebarFooter.tui(api, undefined, meta)
    syncRef = useSync()
    return null
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    keymapRef = keymap
    const off = registerOpencodeKeymap(keymap, renderer, config)
    onCleanup(off)

    return (
      <ClipboardProvider value={options.clipboard}>
        <OpencodeKeymapProvider keymap={keymap}>
          <ToastProvider>
            <RouteProvider initialRoute={{ type: "session", sessionID: routed.id }}>
              <TuiConfigProvider config={config}>
                <PluginRuntimeProvider value={pluginRuntime}>
                  <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                    <PermissionProvider>
                      <ProjectProvider>
                        <LocationProvider>
                          <EditorContextProvider>
                            <ExitProvider exit={() => {}}>
                              <EpilogueProvider set={() => {}}>
                                <SyncProvider>
                                  <DataProvider>
                                    <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                                      <LocalProvider>
                                        <SessionTabsProvider>
                                          <PromptStashProvider>
                                            <DialogProvider>
                                              <FrecencyProvider>
                                                <PromptHistoryProvider>
                                                  <PromptRefProvider>
                                                    <Tabs />
                                                    <Plugins />
                                                    <Show when={options.tabs}>
                                                      <SessionTabsBar />
                                                    </Show>
                                                    <Session />
                                                  </PromptRefProvider>
                                                </PromptHistoryProvider>
                                              </FrecencyProvider>
                                            </DialogProvider>
                                          </PromptStashProvider>
                                        </SessionTabsProvider>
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
      <TestTuiContexts
        directory={directory}
        paths={{ home: "/tmp", state: tmp.path, worktree: directory, ...options.paths }}
      >
        <ArgsProvider>
          <KVProvider>
            <Harness />
          </KVProvider>
        </ArgsProvider>
      </TestTuiContexts>
    ),
    { width: options.width, height: options.height },
  )

  setups.push({ app, dispose: async () => await tmp[Symbol.asyncDispose]() })

  await waitFor(app, () => (keymapRef && syncRef ? true : undefined))
  // The route is usable once the session row has been hydrated.
  await waitFor(app, () => (syncRef!.session.get(routed.id) ? true : undefined))
  const sync = syncRef!
  if (options.permissions) {
    for (const [sessionID, requests] of Object.entries(options.permissions)) sync.set("permission", sessionID, requests)
  }
  if (options.status) {
    for (const [sessionID, status] of Object.entries(options.status)) sync.set("session_status", sessionID, status)
  }
  await settle(app)

  return {
    app,
    events,
    sync,
    requests: calls.requests,
    pages,
    keymap: () => keymapRef!,
    // The route the app is on, so a test can assert where a key press landed.
    route: () => routeRef!,
    // The tab provider's API: open tabs, the active one, close and select.
    tabs: () => tabsRef!,
    // Route changes a test drives while a command is still awaiting input.
    navigate: (sessionID: string) => navigateRef!({ type: "session", sessionID }),
  }
}

// The transcript's ScrollBox, found in the mounted tree. Tests drive it to read
// and move the real scroll window instead of replaying hundreds of wheel events,
// which made paging tests depend on how many rows one wheel step happens to move.
export function scrollBox(app: Setup): ScrollBoxRenderable | undefined {
  const walk = (node: Renderable | undefined): ScrollBoxRenderable | undefined => {
    if (!node) return undefined
    const candidate = node as Renderable & Partial<ScrollBoxRenderable>
    if (typeof candidate.scrollTop === "number" && typeof candidate.scrollTo === "function") return candidate as ScrollBoxRenderable
    for (const child of node.getChildren?.() ?? []) {
      const found = walk(child)
      if (found) return found
    }
    return undefined
  }
  return walk(app.renderer.root)
}

// The frame pump lives in its own module so the tests that mount their own app share it.
export { waitFor }

export async function settle(app: Setup) {
  await Bun.sleep(150)
  await app.renderOnce()
}

export async function frameOf(app: Setup) {
  return captureFrame(app)
}

// Visual evidence for layout reviews: when LAYOUT_CAPTURE_DIR is set, dump the
// current frame as `<name>.txt` (the before/after renders quoted in specs/).
export async function snapshot(app: Setup, name: string) {
  const dir = process.env.LAYOUT_CAPTURE_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await Bun.write(path.join(dir, `${name}.txt`), await frameOf(app))
}

// Joined span text per row; the streaming markdown/code blocks only show up in
// span captures once the frame settles.
export async function spansOf(app: Setup) {
  return (await captureSpans(app)).lines.map((line) => line.spans.map((span) => span.text).join("")).join("\n")
}

// Every span whose text includes `needle`, with its colour and attribute bits.
export async function spansMatching(app: Setup, needle: string) {
  return (await captureSpans(app)).lines.flatMap((line) => line.spans.filter((span) => span.text.includes(needle)))
}

// Overlap detection on the character grid: a frame row never contains two
// primary controls drawn over each other, so look for words glued together.
export async function rows(app: Setup) {
  return (await frameOf(app)).replace(/\n$/, "").split("\n")
}
