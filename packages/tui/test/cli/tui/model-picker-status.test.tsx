/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup, onMount, type JSX } from "solid-js"
import { tmpdir } from "../../fixture/fixture"
import { captureFrame, captureSpans, waitFor, waitUntil } from "../../fixture/frame"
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
import { Toast, ToastProvider } from "../../../src/ui/toast"

type Setup = Awaited<ReturnType<typeof testRender>>

// Rows for the status-cell layout regression: one short pinned name that
// always fits, one 38-column pinned name that must ellipsize in a narrow
// terminal but render in full once the dialog has room, and provider-list
// models including a Pollinations free model with its own right-aligned tag.
function testModel(input: { id: string; name: string; input: number; output: number; context: number }) {
  return {
    id: input.id,
    providerID: "pollinations",
    name: input.name,
    family: "",
    api: { id: input.id, url: "https://gen.pollinations.ai/v1", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: { input: input.input, output: input.output, cache: { read: 0, write: 0 } },
    limit: { context: input.context, output: 16_384 },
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
const NEBULAR_ID = "community/acme/nebular-frontier-13b"
const NEBULAR_NAME = "Nebular Frontier 13B Chat (community)"
const QUANTUM_ID = "community/acme/quantum-harbor-8b"
const QUANTUM_NAME = "Quantum Harbor 8B Instruct (community)"
const FREE_ID = "community/acme/aetherion-cascade-70b"
const FREE_NAME = "Aetherion Cascade Frontier Reasoning 70B (community, free)"
// Wide-character name: 18 CJK glyphs are 18 UTF-16 code units (inside the
// 34-unit truncation budget) but 36 display columns (outside it), so the
// character-counted truncation lets this row overflow its title budget.
const WIDE_ID = "community/acme/qianfan-cosmos-32b"
const WIDE_NAME = "星辰大海量子计算模型星辰大海量子计算 (community)"

const VERBOSE_PROVIDER = "Pollinations Community Relay Extended Catalog"
const VERBOSE_MODEL_ID = "relay/aurora-borealis-70b"

const providersPayload = {
  providers: [
    {
      id: "pollinations",
      name: "Pollinations",
      source: "env",
      env: ["POLLINATIONS_API_KEY"],
      options: {},
      models: Object.fromEntries(
        [
          { ...testModel({ id: "deprecated/model", name: "Deprecated fixture", input: 1, output: 1, context: 4096 }), status: "deprecated" },
          testModel({ id: SHORT_ID, name: SHORT_NAME, input: 0.15, output: 0.9, context: 1_050_000 }),
          testModel({ id: LONG_ID, name: LONG_NAME, input: 0.1, output: 0.1, context: 128_000 }),
          testModel({ id: NEBULAR_ID, name: NEBULAR_NAME, input: 0.1, output: 0.1, context: 128_000 }),
          testModel({ id: QUANTUM_ID, name: QUANTUM_NAME, input: 0.1, output: 0.1, context: 128_000 }),
          { ...testModel({ id: FREE_ID, name: FREE_NAME, input: 0, output: 0, context: 128_000 }), catalogFree: true },
          testModel({ id: WIDE_ID, name: WIDE_NAME, input: 0.1, output: 0.1, context: 128_000 }),
          testModel({
            id: "moonshotai/kimi-k2.7-code",
            name: "Kimi K2.7 Code",
            input: 0.6,
            output: 3,
            context: 262_144,
          }),
        ].map((model) => [model.id, model]),
      ),
    },
    {
      id: "opencode",
      name: "OpenCode",
      source: "env",
      env: [],
      options: {},
      models: {
        "fixture-nano": {
          ...testModel({ id: "fixture-nano", name: "Nano fixture", input: 0, output: 0, context: 4096 }),
          providerID: "opencode",
        },
        "seaglass-alpha": {
          ...testModel({ id: "seaglass-alpha", name: "Seaglass Alpha 1.4", input: 0, output: 0, context: 128_000 }),
          providerID: "opencode",
          catalogFree: true,
        },
        "gpt-5.5-pro": {
          ...testModel({ id: "gpt-5.5-pro", name: "GPT-5.5 Pro", input: 1, output: 2, context: 200_000 }),
          providerID: "opencode",
        },
      },
    },
    {
      id: "relay",
      name: VERBOSE_PROVIDER,
      source: "env",
      env: ["RELAY_API_KEY"],
      options: {},
      models: Object.fromEntries(
        [
          {
            ...testModel({
              id: VERBOSE_MODEL_ID,
              name: "Aurora Borealis 70B Chat (community)",
              input: 0.1,
              output: 0.1,
              context: 128_000,
            }),
            providerID: "relay",
          },
        ].map((model) => [model.id, model]),
      ),
    },
  ],
  default: {},
}

const LONG_FREEAI_NAME = "FreeAI Coding Assistant with a Deliberately Long Catalog Name"
const freeaiProvider = {
  id: "freeai",
  name: "FreeAI",
  source: "env",
  env: ["FREEAI_API_KEY"],
  options: {},
  models: Object.fromEntries(
    [
      ["auto/coding:free", "Auto coding"],
      ["auto/chat:free", "Auto fast"],
      ["auto/reasoning:free", "Auto reasoning"],
      ["namespace/named:free", "Named model"],
      ["namespace/long:free", LONG_FREEAI_NAME],
    ].map(([id, name]) => [
      id,
      { ...testModel({ id, name, input: 0, output: 0, context: 4096 }), providerID: "freeai", catalogFree: true },
    ]),
  ),
}

type ProbeFixture = "ok" | "transient" | "error" | "skipped"

function createHarnessFetch(
  probes: Record<string, ProbeFixture> = {},
  includeFreeAI = false,
  kiloDeny = false,
  chooseFreeAI = false,
) {
  let enabled = false
  let ready = true
  let catalogEmpty = false
  let hidden: string | undefined
  const events = createEventSource()
  const calls = createFetch((url, request) => {
    if (url.pathname === "/provider/free-mode") {
      if (request.method === "PUT" && request.body) enabled = JSON.parse(request.body).enabled === true
      return json({
        enabled,
        automatic: enabled && ready ? (chooseFreeAI ? "auto/coding:free" : "kilo-auto/free") : undefined,
        automaticProviderID: enabled && ready ? (chooseFreeAI ? "freeai" : "kilo") : undefined,
        kiloDataCollection: enabled && kiloDeny ? "deny" : undefined,
        candidates: !enabled || catalogEmpty
          ? []
          : [
              {
                id: "kilo-auto/free",
                providerID: "kilo",
                providerName: "Kilo Gateway",
                name: "Kilo Auto Free",
                ready,
                pinned: false,
                ttft: { latest: 2100, median: 2300, samples: 6 },
              },
              {
                id: "auto/coding:free",
                providerID: "freeai",
                providerName: "FreeAI",
                name: chooseFreeAI ? "FreeAI Auto Coding" : "Inspect Code",
                ready,
                pinned: false,
                ttft: { latest: 1700, median: 1900, samples: 10 },
              },
            ].filter((candidate) => candidate.id !== hidden),
      })
    }
    if (url.pathname === "/provider/ttft") return json({ latest: 1200, median: 1300, samples: 12 })
    if (url.pathname === "/provider/probe" && request.body) {
      const body = JSON.parse(request.body) as { modelID: string }
      const outcome = probes[body.modelID] ?? "ok"
      return json(
        outcome === "skipped" ? { outcome: "transient", latencyMs: 0, skipped: true } : { outcome, latencyMs: 7 },
      )
    }
    if (url.pathname === "/config") return json({})
    if (url.pathname === "/config/providers")
      return json(
        includeFreeAI
          ? { ...providersPayload, providers: [...providersPayload.providers, freeaiProvider] }
          : providersPayload,
      )
    if (url.pathname === "/agent")
      return json(includeFreeAI ? [{ name: "build", mode: "primary", permission: {}, options: {} }] : [])
    if (url.pathname === "/api/agent")
      return json({ location: { directory, project: { id: "proj_test", directory } }, data: [] })
    if (url.pathname === "/session") return json([])
    return undefined
  }, events)
  return {
    events,
    fetch: calls.fetch,
    requests: calls.requests,
    cooldownCatalog: () => {
      ready = false
    },
    emptyCatalog: () => {
      catalogEmpty = true
    },
    hideCandidate: (id: string) => {
      hidden = id
    },
  }
}

type Harness = {
  app: Setup
  dialog: ReturnType<typeof useDialog>
  local: ReturnType<typeof useLocal>
  dispose: () => Promise<void>
  cooldownCatalog: () => void
  emptyCatalog: () => void
  hideCandidate: (id: string) => void
  modeMethods: () => string[]
  modeBodies: () => string[]
  probeCount: () => number
}

async function mountModelDialog(
  width: number,
  height: number,
  seed: {
    favorite?: { providerID: string; modelID: string }[]
    recent?: { providerID: string; modelID: string }[]
    probes?: Record<string, ProbeFixture>
    includeFreeAI?: boolean
    kiloDeny?: boolean
    chooseFreeAI?: boolean
  } = {},
): Promise<Harness> {
  const tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  // Seed the pinned models the way `local.model.toggleFavorite` persists them.
  await Bun.write(
    `${tmp.path}/model.json`,
    JSON.stringify({
      recent: seed.recent ?? [],
      favorite: seed.favorite ?? [
        { providerID: "pollinations", modelID: SHORT_ID },
        { providerID: "pollinations", modelID: LONG_ID },
      ],
      variant: {},
      coupled: {},
    }),
  )
  const { events, fetch, cooldownCatalog, emptyCatalog, hideCandidate, requests } = createHarnessFetch(
    seed.probes,
    seed.includeFreeAI,
    seed.kiloDeny,
    seed.chooseFreeAI,
  )
  const config = createTuiResolvedConfig({})
  let captured: Pick<Harness, "dialog" | "local"> | undefined
  let done!: () => void
  const ready = new Promise<void>((resolve) => {
    done = resolve
  })

  function Capture() {
    const dialog = useDialog()
    const local = useLocal()
    onMount(() => {
      captured = { dialog, local }
      done()
    })
    return null
  }

  function Harness(props: { children: () => JSX.Element }) {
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
      <TestTuiContexts directory={directory} paths={{ home: "/tmp", state: tmp.path, worktree: directory }}>
        <ArgsProvider>
          <KVProvider>
            <Harness>{() => <></>}</Harness>
          </KVProvider>
        </ArgsProvider>
      </TestTuiContexts>
    ),
    { width, height, kittyKeyboard: true },
  )
  await ready
  await waitUntil(() => captured !== undefined)
  if (!captured) throw new Error("model dialog was not captured")
  return {
    app,
    dialog: captured.dialog,
    local: captured.local,
    cooldownCatalog,
    emptyCatalog,
    hideCandidate,
    modeMethods: () =>
      requests.filter((request) => request.pathname === "/provider/free-mode").map((request) => request.method),
    modeBodies: () =>
      requests
        .filter((request) => request.pathname === "/provider/free-mode" && request.method === "PUT")
        .flatMap((request) => (request.body ? [request.body] : [])),
    probeCount: () => requests.filter((request) => request.pathname === "/provider/probe").length,
    async dispose() {
      app.renderer.destroy()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

async function mountPinnedDialog(width: number) {
  const harness = await mountModelDialog(width, 40)
  harness.dialog.replace(() => <DialogModel />)
  const frame = await waitFor(harness.app, () => {
    const text: string = harness.app.captureCharFrame()
    return text.includes("Pinned") && text.includes(SHORT_NAME) && text.includes("●") ? text : undefined
  })
  return { harness, frame }
}

function rowOf(frame: string, marker: string) {
  const line = frame.split("\n").find((line) => line.includes(marker))
  if (!line) throw new Error(`row not found for ${marker}:\n${frame}`)
  return line
}

describe("model picker status cell", () => {
  test("keeps the status fixed on the right and ellipsizes long pinned names at 56 columns", async () => {
    const { harness, frame } = await mountPinnedDialog(56)
    try {
      const short = rowOf(frame, SHORT_NAME)
      expect(short.trimEnd()).toMatch(/● \w+$/)
      const long = rowOf(frame, "Starlight")
      expect(long).toContain("…")
      expect(long).not.toContain("(community)")
      expect(long.trimEnd()).toMatch(/● \w+$/)
      // Both pinned rows anchor the status at the same right edge.
      expect(short.lastIndexOf("●")).toBe(long.lastIndexOf("●"))
      // The last-check age no longer takes a cell anywhere in the dialog.
      expect(frame).not.toContain("ago")
    } finally {
      await harness.dispose()
    }
  })

  test("renders the full pinned name once the dialog has room at 100 columns", async () => {
    const { harness, frame } = await mountPinnedDialog(100)
    try {
      const long = rowOf(frame, LONG_NAME)
      expect(long).not.toContain("…")
      expect(long.trimEnd()).toMatch(/● \w+$/)
    } finally {
      await harness.dispose()
    }
  })

  test("keeps the status fixed on the right when the current model is a long pinned name at 56 columns", async () => {
    // The current-model marker (leading ●) takes a column the budget must
    // already account for, so pin the long name as the current selection.
    const harness = await mountModelDialog(56, 40, {
      recent: [{ providerID: "pollinations", modelID: LONG_ID }],
    })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Pinned") && text.includes("● unknown") ? text : undefined
      })
      const current = rowOf(frame, "Starlight")
      expect(current).toContain("…")
      expect(current).not.toContain("(community)")
      expect(current.trimEnd()).toMatch(/● \w+$/)
      const short = rowOf(frame, SHORT_NAME)
      // The marker column is accounted for: both right edges still align.
      expect(short.trimEnd().length).toBe(current.trimEnd().length)
    } finally {
      await harness.dispose()
    }
  })

  test("keeps every health status fixed on the right at 56 columns", async () => {
    // One favorite per probe outcome. The probe loop settles one favorite
    // per interval tick; the interval is scoped down to 25ms for this test
    // only, so the real probe pipeline (SDK call, outcome mapping, store,
    // re-sort) runs end to end in milliseconds instead of 45s.
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((fn: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) =>
      realSetInterval(fn, ms === 15_000 ? 25 : ms, ...args)) as typeof setInterval
    let harness: Harness | undefined
    try {
      const mounted = await mountModelDialog(56, 40, {
        favorite: [
          { providerID: "pollinations", modelID: LONG_ID },
          { providerID: "pollinations", modelID: NEBULAR_ID },
          { providerID: "pollinations", modelID: QUANTUM_ID },
        ],
        probes: {
          [LONG_ID]: "ok",
          [NEBULAR_ID]: "transient",
          [QUANTUM_ID]: "error",
        },
      })
      harness = mounted
      mounted.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(
        mounted.app,
        () => {
          const text: string = mounted.app.captureCharFrame()
          return text.includes("● working") && text.includes("● degraded") && text.includes("● failing")
            ? text
            : undefined
        },
        2_000,
        "health statuses never settled",
      )
      const working = rowOf(frame, "Starlight")
      const degraded = rowOf(frame, "Nebular")
      const failing = rowOf(frame, "Quantum")
      expect(working.trimEnd()).toMatch(/● working$/)
      expect(degraded.trimEnd()).toMatch(/● degraded$/)
      expect(failing.trimEnd()).toMatch(/● failing$/)
      // "degraded" is one column wider than the others; the right edges
      // still align and each title still makes room with an ellipsis.
      expect(working.trimEnd().length).toBe(degraded.trimEnd().length)
      expect(degraded.trimEnd().length).toBe(failing.trimEnd().length)
      for (const line of [working, degraded, failing]) expect(line).toContain("…")
    } finally {
      globalThis.setInterval = realSetInterval
      await harness?.dispose()
    }
  }, 30_000)

  test("does not report skipped probes as degraded but records real transient results", async () => {
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((fn: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) =>
      realSetInterval(fn, ms === 15_000 ? 25 : ms, ...args)) as typeof setInterval
    let harness: Harness | undefined
    try {
      const model = { providerID: "pollinations", modelID: LONG_ID }
      const probes: Record<string, ProbeFixture> = { [LONG_ID]: "skipped" }
      const mounted = await mountModelDialog(88, 18, { favorite: [model], probes })
      harness = mounted
      mounted.dialog.replace(() => <DialogModel />)
      await waitUntil(() => mounted.probeCount() >= 1)
      // The fixture returns immediately; wait two accelerated interval ticks.
      await Bun.sleep(55)
      await mounted.app.renderOnce()
      expect(mounted.local.model.health(model)).toEqual({ status: "unknown", checked: undefined })
      expect(rowOf(await captureFrame(mounted.app), "Starlight")).toContain("● unknown")
      probes[LONG_ID] = "transient"
      await waitFor(mounted.app, () => {
        const frame = mounted.app.captureCharFrame()
        return frame.includes("● degraded") ? frame : undefined
      })
      expect(mounted.local.model.health(model).status).toBe("degraded")
    } finally {
      globalThis.setInterval = realSetInterval
      await harness?.dispose()
    }
  })

  test("keeps saved deprecated and disabled models accessible without adding them to the catalog", async () => {
    const harness = await mountModelDialog(88, 18, {
      favorite: [
        { providerID: "pollinations", modelID: "deprecated/model" },
        { providerID: "opencode", modelID: "fixture-nano" },
      ],
      recent: [{ providerID: "pollinations", modelID: SHORT_ID }],
    })
    try {
      harness.dialog.replace(() => <DialogModel />)
      await waitFor(harness.app, () => harness.app.captureCharFrame().includes("Free Mode off") ? true : undefined)
      const before = await captureFrame(harness.app)
      expect(before).not.toContain("Deprecated fixture")
      expect(before).not.toContain("Nano fixture")
      const rows = before.split("\n")
      const tabs = rows.findIndex((line) => line.includes("Pinned"))
      await harness.app.mockMouse.click(rows[tabs]!.indexOf("Pinned") + 1, tabs)
      const saved = await waitFor(harness.app, () => {
        const text = harness.app.captureCharFrame()
        return text.includes("Nano fixture") && text.includes("Deprecated fixture") ? text : undefined
      })
      expect(rowOf(saved, "Nano fixture")).toContain("Unavailable")
      const nano = saved.split("\n").findIndex((line) => line.includes("Nano fixture"))
      await harness.app.mockMouse.click(saved.split("\n")[nano]!.indexOf("Nano fixture"), nano)
      expect(harness.local.model.current()?.modelID).not.toBe("fixture-nano")
    } finally {
      await harness.dispose()
    }
  })

  test("shows OpenCode's catalog Free badge beside health without inferring it for other rows", async () => {
    const harness = await mountModelDialog(88, 18, {
      favorite: [{ providerID: "opencode", modelID: "seaglass-alpha" }],
    })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text = harness.app.captureCharFrame()
        return text.includes("● unknown Free") ? text : undefined
      })
      if (process.env.SILVERCODE_PICKER_FRAME_DIR) {
        const spans = await captureSpans(harness.app)
        await Bun.write(`${process.env.SILVERCODE_PICKER_FRAME_DIR}/88x18-zen-badge.json`, JSON.stringify(spans))
      }
      expect(rowOf(frame, "Seaglass Alpha")).toContain("● unknown Free")
      expect(rowOf(frame, "GPT-5.6 Luna")).not.toContain("Free")
    } finally {
      await harness.dispose()
    }
  })

  test("pins only OpenCode models marked free in the provider catalog", async () => {
    const harness = await mountModelDialog(88, 18, {
      favorite: [
        { providerID: "opencode", modelID: "seaglass-alpha" },
        { providerID: "opencode", modelID: "gpt-5.5-pro" },
      ],
    })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const rows = (
        await waitFor(harness.app, () => {
          const frame = harness.app.captureCharFrame()
          return frame.includes("Free Mode off") ? frame : undefined
        })
      ).split("\n")
      const toggle = rows.findIndex((line) => line.includes("Free Mode off"))
      expect(toggle).toBeGreaterThanOrEqual(0)
      await harness.app.mockMouse.click(rows[toggle]!.indexOf("Free Mode off") + 1, toggle)
      await waitFor(harness.app, () => (harness.app.captureCharFrame().includes("Free Mode on") ? true : undefined))
      const payload = JSON.parse(harness.modeBodies()[0]!) as { pins: string[] }
      expect(payload.pins).toContain("opencode:seaglass-alpha")
      expect(payload.pins).not.toContain("opencode:gpt-5.5-pro")
    } finally {
      await harness.dispose()
    }
  })

  test("shows Free for each discovered FreeAI route and named model", async () => {
    const harness = await mountModelDialog(100, 40, { favorite: [], includeFreeAI: true })
    try {
      harness.dialog.replace(() => <DialogModel providerID="freeai" />)
      const frame = await waitFor(harness.app, () => {
        const text = harness.app.captureCharFrame()
        return text.includes("Auto reasoning") && text.includes("Named model") ? text : undefined
      })
      for (const name of ["Auto coding", "Auto fast", "Auto reasoning", "Named model"]) {
        expect(rowOf(frame, name).trimEnd()).toMatch(/Free$/)
      }
    } finally {
      await harness.dispose()
    }
  })

  test("selects the exact namespaced FreeAI model ID", async () => {
    const harness = await mountModelDialog(100, 40, { favorite: [], includeFreeAI: true })
    try {
      harness.dialog.replace(() => <DialogModel providerID="freeai" />)
      await waitFor(harness.app, () => (harness.app.captureCharFrame().includes("Named model") ? true : undefined))
      await harness.app.mockInput.typeText("Named model")
      await waitFor(harness.app, () => (harness.app.captureCharFrame().includes("Named model") ? true : undefined))
      harness.app.mockInput.pressEnter()
      await waitUntil(() => harness.local.model.current()?.modelID === "namespace/named:free")
      expect(harness.local.model.current()).toEqual({ providerID: "freeai", modelID: "namespace/named:free" })
    } finally {
      await harness.dispose()
    }
  })

  test("keeps Free visible next to health when truncating a pinned FreeAI model", async () => {
    const harness = await mountModelDialog(56, 40, {
      favorite: [{ providerID: "freeai", modelID: "namespace/long:free" }],
      recent: [{ providerID: "freeai", modelID: "namespace/long:free" }],
      includeFreeAI: true,
    })
    try {
      // Open on the pinned model, so selecting a row lower in All models
      // cannot scroll the pinned section out of view during initialization.
      await waitUntil(() => harness.local.model.current()?.modelID === "namespace/long:free")
      expect(harness.local.model.favorite()).toContainEqual({ providerID: "freeai", modelID: "namespace/long:free" })
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text = harness.app.captureCharFrame()
        return text.includes("Pinned") && text.includes("FreeAI Coding") ? text : undefined
      })
      const row = rowOf(frame, "FreeAI Coding")
      expect(row.trimEnd()).toMatch(/● (unknown|working) Free$/)
      expect(row).toContain("…")
      expect(row).not.toContain(LONG_FREEAI_NAME)
    } finally {
      await harness.dispose()
    }
  })

  test("keeps the Pollinations Free tag visible when a long model name is truncated", async () => {
    const harness = await mountModelDialog(56, 40, { favorite: [] })
    try {
      harness.dialog.replace(() => <DialogModel providerID="pollinations" />)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Aetherion") && text.includes("Free") ? text : undefined
      })
      const free = rowOf(frame, "Aetherion")
      expect(free).toContain("…")
      expect(free.trimEnd()).toMatch(/Free$/)
      expect(free).not.toContain(FREE_NAME)
    } finally {
      await harness.dispose()
    }
  })

  test("right-aligns provider names before the Free footer", async () => {
    const harness = await mountModelDialog(56, 40, { favorite: [] })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Seaglass Alpha") && text.includes("Aetherion") ? text : undefined
      })
      const openCode = rowOf(frame, "Seaglass Alpha")
      const pollinations = rowOf(frame, "Aetherion")
      expect(openCode.trimEnd()).toMatch(/OpenCode +Free$/)
      expect(pollinations.trimEnd()).toMatch(/Pollinations +Free$/)
      expect(openCode.indexOf("OpenCode") + "OpenCode".length).toBe(
        pollinations.indexOf("Pollinations") + "Pollinations".length,
      )
    } finally {
      await harness.dispose()
    }
  })

  test("keeps the status cell intact when a wide-character name overflows its truncation budget", async () => {
    // Locale.truncate counts UTF-16 code units, so a CJK-heavy name can
    // exceed its display budget. The status cell must survive regardless.
    const harness = await mountModelDialog(56, 40, {
      favorite: [{ providerID: "pollinations", modelID: WIDE_ID }],
    })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("Pinned") && text.includes("● unknown") ? text : undefined
      })
      const wide = rowOf(frame, "星辰")
      expect(wide.trimEnd()).toMatch(/● unknown$/)
    } finally {
      await harness.dispose()
    }
  })

  test("fits both the model title and an overlong provider in a narrow row", async () => {
    const harness = await mountModelDialog(56, 40, { favorite: [] })
    try {
      harness.dialog.replace(() => <DialogModel />)
      const frame = await waitFor(harness.app, () => {
        const text: string = harness.app.captureCharFrame()
        return text.includes("All models") && text.includes("Aurora") ? text : undefined
      })
      const row = rowOf(frame, "Aurora")
      const content = row.trim().replace(/^● /, "")
      const [title, provider, ...remainder] = content.split("…")
      expect(title).toBe("Aurora Borealis 70B Chat ")
      expect(provider?.trim()).toBe("Pollinations")
      expect(VERBOSE_PROVIDER.startsWith(provider?.trim() ?? "")).toBe(true)
      expect(remainder).toEqual([""])
      expect(row.length).toBeLessThanOrEqual(56)
    } finally {
      await harness.dispose()
    }
  })
})

test("shows FreeAI in the automatic header and Kilo only in the alternatives", async () => {
  const harness = await mountModelDialog(88, 18, { chooseFreeAI: true })
  const app = harness.app
  try {
    harness.dialog.replace(() => <DialogModel />)
    const lines = (await waitFor(app, () => {
      const frame = app.captureCharFrame()
      return frame.includes("Free Mode off") ? frame : undefined
    })).split("\n")
    const y = lines.findIndex((line) => line.includes("Free Mode off"))
    await app.mockMouse.click(lines[y]!.indexOf("Free Mode off") + 1, y)
    const frame = await waitFor(app, () => {
      const text = app.captureCharFrame()
      return text.includes("Auto: FreeAI Auto Coding") && text.includes("Kilo Auto Free") ? text : undefined
    })
    expect(frame.match(/FreeAI Auto Coding/g)).toHaveLength(1)
    expect(rowOf(frame, "Kilo Auto Free")).toContain("Ready")
    if (process.env.SILVERCODE_PICKER_FRAME_DIR) {
      const spans = await captureSpans(app)
      await Bun.write(`${process.env.SILVERCODE_PICKER_FRAME_DIR}/88x18-freeai-header.json`, JSON.stringify(spans))
    }
  } finally {
    await harness.dispose()
  }
})

test("shows the configured Kilo collection policy in the narrow picker", async () => {
  const harness = await mountModelDialog(48, 10, { kiloDeny: true })
  const app = harness.app
  try {
    harness.dialog.replace(() => <DialogModel />)
    const lines = (
      await waitFor(app, () => {
        const frame = app.captureCharFrame()
        return frame.includes("Free Mode off") ? frame : undefined
      })
    ).split("\n")
    const y = lines.findIndex((line) => line.includes("Free Mode off"))
    expect(y).toBeGreaterThanOrEqual(0)
    await app.mockMouse.click(lines[y]!.indexOf("Free Mode off") + 1, y)
    await waitFor(app, () => (app.captureCharFrame().includes("Kilo: deny collection requested") ? true : undefined))
    expect(await captureFrame(app)).not.toContain("Kilo may retain or use prompts")
    if (process.env.SILVERCODE_PICKER_FRAME_DIR) {
      const spans = await captureSpans(app)
      await Bun.write(`${process.env.SILVERCODE_PICKER_FRAME_DIR}/48x10-kilo-deny.json`, JSON.stringify(spans))
    }
  } finally {
    await harness.dispose()
  }
})

test("keeps the four-state picker usable on 88×18, 64×14 and 48×10", async () => {
  const harness = await mountModelDialog(88, 18)
  const app = harness.app
  const wait = (value: string) => waitFor(app, () => (app.captureCharFrame().includes(value) ? true : undefined))
  const click = async (value: string) => {
    const lines = (await captureFrame(app)).split("\n")
    const row = lines.findIndex((line) => line.includes(value))
    expect(row).toBeGreaterThanOrEqual(0)
    await app.mockMouse.click(lines[row]!.indexOf(value) + 1, row)
  }
  const save = async (name: string) => {
    if (process.env.SILVERCODE_PICKER_FRAME_DIR) {
      const spans = await captureSpans(app)
      await Bun.write(`${process.env.SILVERCODE_PICKER_FRAME_DIR}/${name}.json`, JSON.stringify(spans))
    }
  }
  try {
    harness.dialog.replace(() => <DialogModel providerID="pollinations" />)
    await wait("Free Mode off")
    await save("88x18-manual")
    app.resize(64, 14)
    await wait("Search model or provider")
    await app.mockInput.typeText("strlght")
    await wait("› Starlight")
    await save("64x14-manual")
    app.mockInput.pressTab()
    app.mockInput.pressArrow("right")
    await wait("Time to first token")
    await wait("1.3s")
    await save("64x14-details")
    app.mockInput.pressEscape()
    await wait("› Starlight")
    expect(await captureFrame(app)).not.toContain("Time to first token")
    await click("Free Mode off")
    await wait("Free Mode on")
    await wait("Auto: Kilo Auto Free")
    await wait("Kilo may retain or use prompts")
    expect(await captureFrame(app)).toContain("Select model")
    await save("64x14-auto")
    // Switch clears view state but must not silently rewrite the manual model.
    expect(harness.local.model.current()?.providerID).not.toBe("openrouter")
    app.resize(48, 10)
    await wait("Esc Close")
    expect(await captureFrame(app)).toContain("Kilo may retain or use prompts")
    await save("48x10-auto")
    // Every route refused and is cooling down: the routes stay on screen with
    // their Cooldown status instead of the list vanishing as if there were none.
    harness.cooldownCatalog()
    harness.dialog.clear()
    harness.dialog.replace(() => <DialogModel />)
    const cooled = await waitFor(app, () => {
      const text: string = app.captureCharFrame()
      return text.includes("Kilo Auto Free") && text.includes("Cooldown") ? text : undefined
    })
<<<<<<< Updated upstream
    expect(cooled).toContain("Inspect Code")
=======
    // At 48x10 one row fits, so the counter proves both routes are still listed.
    expect(cooled).toContain("1-1 / 2")
>>>>>>> Stashed changes
    expect(cooled).not.toContain("No free model available")
    await save("48x10-cooldown")

    // An empty catalog is the only case that earns the empty state.
    harness.emptyCatalog()
    harness.dialog.clear()
    harness.dialog.replace(() => <DialogModel />)
    await wait("No free model available")
    await wait("No inference request sent")
    await save("48x10-empty")
    const lines = (await captureFrame(app)).split("\n")
    expect(lines.join("\n")).not.toContain("Inspect Code")
    expect(lines.join("\n")).not.toContain("Kilo Auto Free")
    const footer = lines.findIndex((line) => line.includes("Esc Close"))
    expect(footer).toBe(8)
    expect(lines[9]?.trim()).toBe("")
    const beforeRefresh = harness.modeMethods()
    await click("Check again")
    await waitUntil(() => harness.modeMethods().length > beforeRefresh.length)
    expect(harness.modeMethods().slice(beforeRefresh.length)).toEqual(["GET"])
  } finally {
    await harness.dispose()
  }
})

for (const [width, height] of [[88, 18], [64, 14], [48, 10]] as const) {
  test(`wheel and hover leave the model selection alone at ${width}×${height}`, async () => {
    const harness = await mountModelDialog(width, height, { favorite: [], includeFreeAI: true })
    const app = harness.app
    const highlight = (frame: string) => frame.split("\n").find((line) => line.trimStart().startsWith("› "))
    const frameAfter = async () => {
      await app.renderOnce()
      return captureFrame(app)
    }
    const save = async (state: string) => {
      const directory = process.env.SILVERCODE_PICKER_FRAME_DIR
      if (directory) await Bun.write(`${directory}/scroll-${width}x${height}-${state}.json`, JSON.stringify(await captureSpans(app)))
    }
    try {
      harness.dialog.replace(() => <DialogModel />)
      await waitFor(app, () => (app.captureCharFrame().includes("Free Mode off") ? true : undefined))
      // Start with the cursor on the first row, regardless of the current manual model.
      for (let i = 0; i < 20; i++) app.mockInput.pressArrow("up")
      const initial = await frameAfter()
      expect(initial).toMatch(/\b1-\d+ \/ \d+/)
      const selected = highlight(initial)
      expect(selected).toBeDefined()
      const y = initial.split("\n").findIndex((line) => line === selected)
      expect(y).toBeGreaterThanOrEqual(0)
      await save("before")

      await app.mockMouse.scroll(4, y, "down")
      const afterWheel = await frameAfter()
      expect(afterWheel).toMatch(/\b2-\d+ \/ \d+/)
      expect(highlight(afterWheel)).toBeUndefined()
      expect(afterWheel.split("\n")[y]?.trim()).not.toBe(initial.split("\n")[y]?.trim())

      await app.mockMouse.moveTo(9, y)
      const afterHover = await frameAfter()
      expect(afterHover).toBe(afterWheel)
      expect(highlight(afterHover)).toBeUndefined()
      await save("scrolled")

      await app.mockMouse.scroll(4, y, "up")
      const restored = await frameAfter()
      expect(restored).toMatch(/\b1-\d+ \/ \d+/)
      expect(highlight(restored)).toBe(selected)
      app.mockInput.pressArrow("down")
      const keyboardHighlight = highlight(await frameAfter())
      expect(keyboardHighlight).toBeDefined()
      expect(keyboardHighlight).not.toBe(selected)
      app.mockInput.pressArrow("up")
      expect(highlight(await frameAfter())).toBe(selected)

      // The same row does become selected on an explicit click (right-click opens details).
      await app.mockMouse.scroll(4, y, "down")
      const newRow = (await frameAfter()).split("\n")[y]?.trim()
      await app.mockMouse.click(9, y, 2)
      await waitFor(app, () => (app.captureCharFrame().includes("Time to first token") ? true : undefined))
      app.mockInput.pressEscape()
      const afterClick = await frameAfter()
      expect(highlight(afterClick)?.trim().slice(2)).toBe(newRow)
    } finally {
      await harness.dispose()
    }
  })
}

// A fresh process can land here with no refusal anywhere: the current model is a
// free route its provider is not listing right now, while another free route is
// ready. Nothing is cooling down, so a cooldown-only explanation does not cover
// this screen - and the old picker showed the same "No free model available".
test("keeps the ready free route visible when the current pin is not in the listing", async () => {
  const harness = await mountModelDialog(72, 20)
  try {
    harness.hideCandidate("kilo-auto/free")
    harness.local.model.set({ providerID: "kilo", modelID: "kilo-auto/free" }, { recent: true })
    await harness.app.renderOnce()
    harness.dialog.replace(() => <DialogModel />)
    await waitFor(harness.app, () => {
      const text: string = harness.app.captureCharFrame()
      return text.includes("Free Mode off") ? text : undefined
    })
    harness.app.mockInput.pressKey("TAB")
    harness.app.mockInput.pressKey("TAB")
    harness.app.mockInput.pressKey("TAB")
    harness.app.mockInput.pressKey("RETURN")
    const frame = await waitFor(harness.app, () => {
      const text: string = harness.app.captureCharFrame()
      return text.includes("Free Mode on") && (text.includes("Ready") || text.includes("No free model available"))
        ? text
        : undefined
    })
    expect(frame).toContain("Ready")
    expect(frame).not.toContain("No free model available")
  } finally {
    await harness.dispose()
  }
}, 30_000)
