/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup, onMount, type JSX } from "solid-js"
import { tmpdir } from "../../fixture/fixture"
import { captureSpans, waitFor, waitUntil } from "../../fixture/frame"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "../../fixture/tui-sdk"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { TuiConfigProvider } from "../../../src/config"
import { ArgsProvider } from "../../../src/context/args"
import { ClipboardProvider } from "../../../src/context/clipboard"
import { DataProvider } from "../../../src/context/data"
import { DialogModel } from "../../../src/component/dialog-model"
import { EditorContextProvider } from "../../../src/context/editor"
import { EpilogueProvider } from "../../../src/context/epilogue"
import { ExitProvider } from "../../../src/context/exit"
import { KVProvider } from "../../../src/context/kv"
import { LocalProvider, useLocal } from "../../../src/context/local"
import { LocationProvider } from "../../../src/context/location"
import { PermissionProvider } from "../../../src/context/permission"
import { ProjectProvider } from "../../../src/context/project"
import { PromptRefProvider } from "../../../src/context/prompt"
import { RouteProvider } from "../../../src/context/route"
import { SDKProvider } from "../../../src/context/sdk"
import { SyncProvider } from "../../../src/context/sync"
import { ThemeProvider } from "../../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/keymap"
import { createPluginRuntime, PluginRuntimeProvider } from "../../../src/plugin/runtime"
import { FrecencyProvider } from "../../../src/prompt/frecency"
import { PromptHistoryProvider } from "../../../src/prompt/history"
import { PromptStashProvider } from "../../../src/prompt/stash"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider, useToast } from "../../../src/ui/toast"

type Setup = Awaited<ReturnType<typeof testRender>>

// One short pinned model that stays listed, one long pinned model whose
// listing entry the tests remove and restore.
function testModel(input: { id: string; name: string }) {
  return {
    id: input.id,
    providerID: "pollinations",
    name: input.name,
    family: "",
    api: { id: input.id, url: "https://gen.pollinations.ai/v1", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0.1, output: 0.1, cache: { read: 0, write: 0 } },
    limit: { context: 128_000, output: 16_384 },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  }
}

const SHORT_ID = "openai/gpt-5.6-luna"
const SHORT_NAME = "GPT-5.6 Luna"
const LONG_ID = "community/acme/starlight-cascade-70b"
const LONG_NAME = "Starlight Cascade 70B Chat (community)"

function providersPayload(input: { withLong: boolean; discoveryFailed?: string[]; omitProvider?: boolean }) {
  const models = [testModel({ id: SHORT_ID, name: SHORT_NAME })]
  if (input.withLong) models.push(testModel({ id: LONG_ID, name: LONG_NAME }))
  return {
    providers: input.omitProvider
      ? []
      : [
          {
            id: "pollinations",
            name: "Pollinations",
            source: "env",
            env: ["POLLINATIONS_API_KEY"],
            options: {},
            models: Object.fromEntries(models.map((model) => [model.id, model])),
          },
        ],
    default: {},
    discoveryFailed: input.discoveryFailed,
  }
}

function createHarnessFetch(payload: { current: ReturnType<typeof providersPayload> }) {
  const events = createEventSource()
  const calls = createFetch((url, request) => {
    if (url.pathname === "/provider/free-mode")
      return json({ enabled: false, automatic: undefined, candidates: [] })
    if (url.pathname === "/provider/probe" && request.body) return json({ outcome: "ok" })
    if (url.pathname === "/config") return json({})
    if (url.pathname === "/config/providers") return json(payload.current)
    if (url.pathname === "/agent") return json([])
    if (url.pathname === "/api/agent")
      return json({ location: { directory, project: { id: "proj_test", directory } }, data: [] })
    if (url.pathname === "/session") return json([])
    return undefined
  }, events)
  return { events, fetch: calls.fetch }
}

type Harness = {
  app: Setup
  dialog: ReturnType<typeof useDialog>
  local: ReturnType<typeof useLocal>
  toast: ReturnType<typeof useToast>
  events: ReturnType<typeof createEventSource>
  destroyRenderer: () => void
}

async function mountModelDialog(input: {
  width: number
  tmp: { path: string }
  payload: { current: ReturnType<typeof providersPayload> }
  seedFavorite?: { providerID: string; modelID: string; name?: string; providerName?: string }[]
}): Promise<Harness> {
  await Bun.write(`${input.tmp.path}/kv.json`, "{}")
  if (input.seedFavorite) {
    await Bun.write(
      `${input.tmp.path}/model.json`,
      JSON.stringify({ recent: [], favorite: input.seedFavorite, variant: {}, coupled: {} }),
    )
  }
  const { events, fetch } = createHarnessFetch(input.payload)
  const config = createTuiResolvedConfig({})
  let captured: Pick<Harness, "dialog" | "local" | "toast"> | undefined
  let done!: () => void
  const ready = new Promise<void>((resolve) => {
    done = resolve
  })

  function Capture() {
    const dialog = useDialog()
    const local = useLocal()
    const toast = useToast()
    onMount(() => {
      captured = { dialog, local, toast }
      done()
    })
    return null
  }

  function HarnessRoot(props: { children: () => JSX.Element }) {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const off = registerOpencodeKeymap(keymap, renderer, config)
    onCleanup(off)
    return (
      <ClipboardProvider>
        <OpencodeKeymapProvider keymap={keymap}>
          <ToastProvider>
            <RouteProvider initialRoute={{ type: "home" }}>
              <TuiConfigProvider config={config}>
                <PluginRuntimeProvider value={createPluginRuntime()}>
                  <SDKProvider url="http://test" directory={directory} fetch={fetch} events={events.source}>
                    <PermissionProvider>
                      <ProjectProvider>
                        <LocationProvider>
                          <EditorContextProvider>
                            <ExitProvider exit={() => {}}>
                              <EpilogueProvider set={() => {}}>
                                <SyncProvider>
                                  <DataProvider>
                                    <ThemeProvider mode="dark">
                                      <LocalProvider>
                                        <PromptStashProvider>
                                          <DialogProvider>
                                            <Capture />
                                            <FrecencyProvider>
                                              <PromptHistoryProvider>
                                                <PromptRefProvider>{props.children()}</PromptRefProvider>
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
      <TestTuiContexts directory={directory} paths={{ home: "/tmp", state: input.tmp.path, worktree: directory }}>
        <ArgsProvider>
          <KVProvider>
            <HarnessRoot>{() => <></>}</HarnessRoot>
          </KVProvider>
        </ArgsProvider>
      </TestTuiContexts>
    ),
    { width: input.width, height: 40, kittyKeyboard: true },
  )
  await ready
  await waitUntil(() => captured !== undefined)
  if (!captured) throw new Error("model dialog was not captured")
  return {
    app,
    dialog: captured.dialog,
    local: captured.local,
    toast: captured.toast,
    events,
    destroyRenderer() {
      app.renderer.destroy()
    },
  }
}

async function openPicker(harness: Harness, marker: string) {
  harness.dialog.replace(() => <DialogModel />)
  await waitFor(harness.app, () => {
    const text: string = harness.app.captureCharFrame()
    return text.includes("All models") && text.includes("Pinned") ? text : undefined
  })
  // The pin comes from the persisted model file and the row from the provider
  // listing, both of which land after the first paint; give the row a budget
  // that survives a loaded runner instead of the default two seconds.
  return waitFor(
    harness.app,
    () => {
      const text: string = harness.app.captureCharFrame()
      return text.includes(marker) ? text : undefined
    },
    2000,
    `row never showed ${marker}`,
  )
}

// Re-fetch the provider listing the way a server instance refresh does.
function refreshListing(harness: Harness) {
  harness.events.emit({
    directory,
    payload: { id: `evt_${Date.now()}`, type: "server.instance.disposed", properties: { directory } },
  })
}

function rowOf(frame: string, marker: string) {
  const line = frame.split("\n").find((line) => line.includes(marker))
  if (!line) throw new Error(`row not found for ${marker}:\n${frame}`)
  return line
}

function rowCount(frame: string, marker: string) {
  return frame.split("\n").filter((line) => line.includes(marker)).length
}

async function readModelJson(tmp: { path: string }) {
  return JSON.parse(await Bun.file(`${tmp.path}/model.json`).text()) as {
    favorite: { providerID: string; modelID: string; name?: string; providerName?: string }[]
  }
}

// The store's save() chain is async: read the persisted file only once it
// reflects the expected state instead of racing the write.
async function waitForModelJson(
  tmp: { path: string },
  predicate: (stored: {
    favorite: { providerID: string; modelID: string; name?: string; providerName?: string }[]
  }) => boolean,
) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const stored = await readModelJson(tmp).catch(() => undefined)
    if (stored && predicate(stored)) return stored
    await Bun.sleep(5)
  }
  throw new Error("model.json never reached the expected state")
}

describe("model picker pinned models missing from the provider listing", () => {
  test("distinguishes a discovery outage from successful absence and recovery, even if the only provider disappears", async () => {
    const tmp = await tmpdir()
    const payload = {
      current: providersPayload({ withLong: false, omitProvider: true, discoveryFailed: ["pollinations"] }),
    }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" }],
    })
    const getRow = (status: string) =>
      waitFor(harness.app, () => {
        const frame: string = harness.app.captureCharFrame()
        const row = frame.split("\n").find((line) => line.includes("Starlight") && line.trimEnd().endsWith(status))
        return frame.includes("Pinned") && row ? row : undefined
      })
    try {
      await openPicker(harness, "Unavailable")
      expect(await getRow("Unavailable")).toContain("Pollinations")
      payload.current = providersPayload({ withLong: false, omitProvider: true })
      refreshListing(harness)
      expect(await getRow("Gone")).toContain("Pollinations")
      payload.current = providersPayload({ withLong: true })
      refreshListing(harness)
      expect(await getRow("● unknown")).toContain(LONG_NAME)
      expect(harness.local.model.favorite().filter((item) => item.modelID === LONG_ID)).toHaveLength(1)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("pins a listed model through the Pin keybind and renders its snapshot after the listing drops it", async () => {
    // Covers the pin path itself (modelSnapshot on toggleFavorite), which the
    // other tests bypass by seeding model.json directly.
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: true }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [],
    })
    try {
      // The search filter covers the listed provider options; one match is
      // the only (hence selected) row, so ctrl+f pins exactly it.
      harness.dialog.replace(() => <DialogModel />)
      await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("All models") && text.includes(LONG_NAME.slice(0, 20)) ? text : undefined
      })
      await harness.app.mockInput.typeText("Starlight")
      await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        // The search box echoes the query; the single result row is what
        // proves the filter narrowed to exactly this model.
        const rows = text.split("\n").filter((line) => line.includes("Starlight Cascade"))
        return rows.length === 1 && !text.includes(SHORT_NAME) ? text : undefined
      })
      harness.app.mockInput.pressKey("f", { ctrl: true })
      await waitUntil(() => harness.local.model.favorite().some((item) => item.modelID === LONG_ID))
      // The pin captured the display snapshot.
      const pinned = harness.local.model.favorite().find((item) => item.modelID === LONG_ID)
      expect(pinned?.name).toBe(LONG_NAME)
      expect(pinned?.providerName).toBe("Pollinations")
      await waitForModelJson(tmp, (stored) =>
        stored.favorite.some((item) => item.modelID === LONG_ID && item.name === LONG_NAME),
      )
    } finally {
      harness.destroyRenderer()
    }
    // The listing drops the model; a fresh mount renders the row from the
    // snapshot written by the pin, not from a seeded file.
    payload.current = providersPayload({ withLong: false })
    const second = await mountModelDialog({ width: 72, tmp, payload })
    try {
      const frame = await openPicker(second, "Gone")
      const gone = rowOf(frame, "Starlight")
      expect(gone).toContain("Starlight Cascade 70B Chat")
      expect(gone).toContain("Pollinations")
      expect(gone.trimEnd()).toMatch(/Gone$/)
    } finally {
      second.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("aligns the gone row's name with the normal pinned rows' name column", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [
        { providerID: "pollinations", modelID: SHORT_ID, name: SHORT_NAME, providerName: "Pollinations" },
        { providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" },
      ],
    })
    try {
      const frame = await openPicker(harness, "Gone")
      // The name starts at the same column as an available pinned model's
      // name; the right-aligned description column would shift it right.
      const normal = rowOf(frame, SHORT_NAME)
      const gone = rowOf(frame, "Starlight")
      expect(gone.indexOf("Starlight")).toBe(normal.indexOf(SHORT_NAME))
      expect(gone).toContain("Pollinations")
      expect(gone.trimEnd()).toMatch(/Gone$/)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("unpins a missing model through the picker's actual Pin keybind", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [
        { providerID: "pollinations", modelID: SHORT_ID, name: SHORT_NAME, providerName: "Pollinations" },
        { providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" },
      ],
    })
    try {
      await openPicker(harness, "Gone")
      // First row is the listed pinned model; it holds the selection. Read
      // its ink, move down, and only press the real model_favorite_toggle
      // binding (ctrl+f) once the gone row carries that same selected ink —
      // on a busy runner the keypress can otherwise land on the wrong row.
      const fgOf = async (marker: string) => {
        const spans = await captureSpans(harness.app)
        for (const line of spans.lines) {
          const hit = line.spans.find((span) => span.text.includes(marker))
          if (hit) return hit.fg
        }
        return undefined
      }
      const selectedFg = await fgOf(SHORT_NAME)
      const goneSelected = async () => {
        const fg = await fgOf("Starlight")
        return (
          fg !== undefined &&
          selectedFg !== undefined &&
          fg.r === selectedFg.r &&
          fg.g === selectedFg.g &&
          fg.b === selectedFg.b
        )
      }
      const waitSelected = async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (await goneSelected()) return true
          await harness.app.renderOnce()
          await Bun.sleep(5)
        }
        return false
      }
      // Either row can be first depending on how the pins sort, so walk to
      // the gone row from whichever neighbour the selection starts on.
      harness.app.mockInput.pressKey("ARROW_DOWN")
      if (!(await waitSelected())) {
        harness.app.mockInput.pressKey("ARROW_UP")
        if (!(await waitSelected())) throw new Error("gone row never became the selected row")
      }
      harness.app.mockInput.pressKey("f", { ctrl: true })
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Pinned") && !text.includes("Starlight") ? text : undefined
      })
      // The keypress removed exactly the gone pin; the listed pin survives.
      expect(harness.local.model.favorite().some((item) => item.modelID === LONG_ID)).toBe(false)
      expect(harness.local.model.favorite().some((item) => item.modelID === SHORT_ID)).toBe(true)
      const stored = await waitForModelJson(tmp, (stored) => !stored.favorite.some((item) => item.modelID === LONG_ID))
      expect(rowOf(frame, SHORT_NAME).trimEnd()).toMatch(/● \w+$/)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("keeps a disappeared pinned model visible with a gone status", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [
        { providerID: "pollinations", modelID: SHORT_ID, name: SHORT_NAME, providerName: "Pollinations" },
        { providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" },
      ],
    })
    try {
      const frame = await openPicker(harness, "Gone")
      // The disappeared pinned model renders from its snapshot: real name,
      // provider identity and a clear gone status instead of vanishing.
      // (The full name is ellipsized at this width; the row keeps its start.)
      const gone = rowOf(frame, "Starlight")
      expect(gone).toContain("Starlight Cascade 70B Chat")
      expect(gone).toContain("Pollinations")
      expect(gone.trimEnd()).toMatch(/Gone$/)
      // The pin itself is preserved.
      expect(harness.local.model.favorite().some((item) => item.modelID === LONG_ID)).toBe(true)
      // The still-listed pinned model behaves normally.
      expect(rowOf(frame, SHORT_NAME).trimEnd()).toMatch(/● unknown$/)
      // The gone row does not leak into the provider sections as a duplicate.
      expect(rowCount(frame, "Starlight")).toBe(1)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("renders a disappeared pinned model from its raw IDs when no snapshot was stored", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      // Legacy entry from before snapshots existed: only the IDs survive.
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID }],
    })
    try {
      const frame = await openPicker(harness, "Gone")
      const gone = rowOf(frame, LONG_ID.slice(0, 20))
      // No snapshot was ever stored, so both the name and the provider fall
      // back to the raw IDs instead of a display name.
      expect(gone).toContain(LONG_ID.slice(0, 20))
      expect(gone).toContain("pollinations")
      expect(gone.trimEnd()).toMatch(/Gone$/)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("restores a reappearing pinned model to its normal status", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" }],
    })
    try {
      const gone = await openPicker(harness, "Gone")
      expect(rowOf(gone, "Starlight").trimEnd()).toMatch(/Gone$/)
      // The provider lists the model again: the status recovers on its own.
      payload.current = providersPayload({ withLong: true })
      refreshListing(harness)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        const line = text.split("\n").find((line) => line.includes("Starlight"))
        return line && /● unknown$/.test(line.trimEnd()) ? text : undefined
      })
      expect(rowOf(frame, "Starlight").trimEnd()).not.toContain("Gone")
      // Recovery did not drop or duplicate the pin.
      expect(harness.local.model.favorite().filter((item) => item.modelID === LONG_ID)).toHaveLength(1)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("removes a missing pinned model entirely when it is explicitly unpinned", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [
        { providerID: "pollinations", modelID: SHORT_ID, name: SHORT_NAME, providerName: "Pollinations" },
        { providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" },
      ],
    })
    try {
      await openPicker(harness, "Gone")
      // The same toggle path the Pin action calls.
      harness.local.model.toggleFavorite({ providerID: "pollinations", modelID: LONG_ID })
      await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Pinned") && !text.includes("Starlight") ? text : undefined
      })
      expect(harness.local.model.favorite().some((item) => item.modelID === LONG_ID)).toBe(false)
      // The removal is persisted, not just in memory.
      const stored = await waitForModelJson(tmp, (stored) => !stored.favorite.some((item) => item.modelID === LONG_ID))
      expect(stored.favorite.some((item) => item.modelID === SHORT_ID)).toBe(true)
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("keeps a disappeared pinned model across restarts and listing refreshes", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const first = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" }],
    })
    try {
      const frame = await openPicker(first, "Gone")
      expect(rowOf(frame, "Starlight").trimEnd()).toMatch(/Gone$/)
    } finally {
      first.destroyRenderer()
    }
    // Restart with the same state directory: nothing re-seeds model.json, so
    // only the persisted pin can bring the row back.
    const second = await mountModelDialog({ width: 72, tmp, payload })
    try {
      const frame = await openPicker(second, "Gone")
      expect(rowOf(frame, "Starlight").trimEnd()).toMatch(/Gone$/)
      // A refresh while the model is still unlisted changes nothing.
      refreshListing(second)
      const refreshed = await waitFor(second.app, () => {
        const text: string = second.app.captureCharFrame()
        return text.includes("Starlight") && text.includes("Gone") ? text : undefined
      })
      expect(rowCount(refreshed, "Starlight")).toBe(1)
      expect(second.local.model.favorite().filter((item) => item.modelID === LONG_ID)).toHaveLength(1)
    } finally {
      second.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("survives repeated listing updates without duplicates or corrupted pin state", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: true }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" }],
    })
    try {
      await openPicker(harness, "● unknown")
      for (const withLong of [false, true, false]) {
        payload.current = providersPayload({ withLong })
        refreshListing(harness)
        const marker = withLong ? "● unknown" : "Gone"
        const frame = await waitFor(harness.app, () => {
          const text: string = harness.app.captureCharFrame()
          const line = text.split("\n").find((line) => line.includes("Starlight"))
          return line && line.trimEnd().endsWith(marker) ? text : undefined
        })
        expect(rowCount(frame, "Starlight")).toBe(1)
      }
      // One pin, one persisted entry, snapshot metadata intact.
      expect(harness.local.model.favorite().filter((item) => item.modelID === LONG_ID)).toHaveLength(1)
      const stored = await waitForModelJson(tmp, (stored) =>
        stored.favorite.some((item) => item.modelID === LONG_ID && item.name === LONG_NAME),
      )
      const entries = stored.favorite.filter((item) => item.modelID === LONG_ID)
      expect(entries).toHaveLength(1)
      expect(entries[0].name).toBe(LONG_NAME)
      expect(entries[0].providerName).toBe("Pollinations")
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)

  test("explains a missing pinned model instead of selecting it", async () => {
    const tmp = await tmpdir()
    const payload = { current: providersPayload({ withLong: false }) }
    const harness = await mountModelDialog({
      width: 72,
      tmp,
      payload,
      seedFavorite: [{ providerID: "pollinations", modelID: LONG_ID, name: LONG_NAME, providerName: "Pollinations" }],
    })
    try {
      await openPicker(harness, "Gone")
      const before = harness.local.model.current()
      // The only row in the Pinned tab is the gone pin, so Enter lands on it.
      harness.app.mockInput.pressKey("RETURN")
      await waitUntil(() => harness.toast.currentToast !== null)
      expect(harness.toast.currentToast?.message).toContain("is no longer listed by Pollinations")
      // Nothing was selected, and the picker stays open so a usable row can
      // still be picked.
      expect(harness.local.model.current()).toEqual(before)
      expect(harness.app.captureCharFrame()).toContain("Starlight")
    } finally {
      harness.destroyRenderer()
      await tmp[Symbol.asyncDispose]()
    }
  }, 30_000)
})
