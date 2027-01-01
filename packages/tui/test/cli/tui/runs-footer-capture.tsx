/** @jsxImportSource @opentui/solid */
// Live-render capture for the runs-footer collapse (#972): a run of aborted
// turns and a run of errored turns, each painting one footer. Synthetic data
// only. See docs/review-text-evidence/README.md for the recording procedure.
//
//   script -q -e -c 'stty cols 110 rows 30; bun test/cli/tui/runs-footer-capture.tsx' /dev/null > runs-footer.ansi

import { createMemo, For, onCleanup } from "solid-js"
import { render, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import type { AssistantMessage, Message, Part, Provider } from "@opencode-ai/sdk/v2"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../fixture/fixture"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { createEventSource, createFetch, json } from "../../fixture/tui-sdk"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { ArgsProvider } from "../../../src/context/args"
import { KVProvider } from "../../../src/context/kv"
import { ProjectProvider } from "../../../src/context/project"
import { SDKProvider } from "../../../src/context/sdk"
import { SyncProvider, useSync } from "../../../src/context/sync"
import { PermissionProvider } from "../../../src/context/permission"
import { ExitProvider } from "../../../src/context/exit"
import { RouteProvider } from "../../../src/context/route"
import { LocalProvider } from "../../../src/context/local"
import { ThemeProvider } from "../../../src/context/theme"
import { TuiConfigProvider, useTuiConfig } from "../../../src/config"
import { ToastProvider } from "../../../src/ui/toast"
import { DialogProvider } from "../../../src/ui/dialog"
import { LocationProvider } from "../../../src/context/location"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/keymap"
import { AssistantMessageRow, SessionContext, CaptureUserMessage } from "../../../src/routes/session"
import { createExecutionReviewIndex } from "../../../src/routes/session/review-execution"
import { computeActivityGroups } from "../../../src/util/activity"
import { waitUntil } from "../../fixture/frame"
import { assistantMessage, userMessage, textPart, sessionInfo } from "../../fixture/session-route"

const SESSION = "ses_runs_footer"
const BASE = 1_700_000_000_000
const at = (offset: number) => BASE + offset * 1000

type Sync = ReturnType<typeof useSync>

function turn(id: string, options: { model?: string; finish?: string; error?: unknown } = {}): AssistantMessage {
  return {
    id,
    sessionID: SESSION,
    role: "assistant" as const,
    time: { created: at(1), completed: at(2) },
    parentID: "msg_user",
    modelID: options.model ?? "auto-free",
    providerID: "auto",
    mode: "work",
    agent: "work",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    finish: options.finish ?? "error",
    ...(options.error ? { error: options.error as any } : {}),
  }
}

const aborted = { name: "MessageAbortedError", data: { message: "The operation was aborted." } }
const rateLimited = {
  name: "APIError",
  data: { message: "429 Too Many Requests: rate limited by provider. Retry in 8s.", isRetryable: true },
}

async function mount(options: { entries: { info: Message; parts: Part[] }[] }) {
  const tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")
  const events = createEventSource()
  const persisted = options.entries
  const calls = createFetch((url) => {
    if (url.pathname === `/session/${SESSION}/message`) return json(persisted)
    return undefined
  }, events)

  let sync!: Sync

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const tui = useTuiConfig()
    onCleanup(registerOpencodeKeymap(keymap, renderer, tui))

    const storeSync = useSync()
    sync = storeSync
    const activity = createMemo(() =>
      computeActivityGroups(
        (storeSync.data.message[SESSION] ?? []).map((message) => ({
          message,
          parts: storeSync.data.part[message.id] ?? [],
        })),
      ),
    )
    const reviewExecution = createMemo(() => createExecutionReviewIndex(storeSync.data.message[SESSION] ?? [], storeSync.data.part))
    const ctxValue = {
      get width() {
        return 110
      },
      sessionID: SESSION,
      conceal: () => true,
      thinkingMode: () => "hide" as const,
      showThinking: () => true,
      showTimestamps: () => false,
      showDetails: () => true,
      showGenericToolOutput: () => false,
      diffWrapMode: () => "word" as const,
      providers: () => new Map<string, Provider>(),
      sync: storeSync,
      tui,
      activity: () => activity(),
      reviewExecution,
      activityAllExpanded: () => false,
      activityExpanded: () => false,
      toggleActivity: () => {},
    }
    return (
      <OpencodeKeymapProvider keymap={keymap}>
        <DialogProvider>
          <SessionContext.Provider value={ctxValue}>
            <LocationProvider location={{ directory: "/tmp", workspaceID: undefined }}>
              <For each={storeSync.data.message[SESSION] ?? []}>
                {(message, index) =>
                  message.role === "assistant" ? (
                    <AssistantMessageRow
                      message={message as AssistantMessage}
                      parts={storeSync.data.part[message.id] ?? []}
                      last={index() === (storeSync.data.message[SESSION] ?? []).length - 1}
                    />
                  ) : (
                    <CaptureUserMessage message={message} parts={storeSync.data.part[message.id] ?? []} index={index()} onMouseUp={() => {}} />
                  )
                }
              </For>
            </LocationProvider>
          </SessionContext.Provider>
        </DialogProvider>
      </OpencodeKeymapProvider>
    )
  }

  await render(
    () => (
      <TestTuiContexts directory="/tmp" paths={{ home: "/tmp", state, worktree: "/tmp" }}>
        <ExitProvider exit={() => {}}>
          <ArgsProvider>
            <KVProvider>
              <ToastProvider>
                <RouteProvider initialRoute={{ type: "session", sessionID: SESSION }}>
                  <TuiConfigProvider config={createTuiResolvedConfig()}>
                    <SDKProvider url="http://test" directory="/tmp" fetch={calls.fetch} events={events.source}>
                      <PermissionProvider>
                        <ProjectProvider>
                          <SyncProvider>
                            <ThemeProvider mode="dark">
                              <LocalProvider>
                                <Harness />
                              </LocalProvider>
                            </ThemeProvider>
                          </SyncProvider>
                        </ProjectProvider>
                      </PermissionProvider>
                    </SDKProvider>
                  </TuiConfigProvider>
                </RouteProvider>
              </ToastProvider>
            </KVProvider>
          </ArgsProvider>
        </ExitProvider>
      </TestTuiContexts>
    ),
    { screenMode: "alternate-screen", exitOnCtrlC: false },
  )

  await waitUntil(() => sync !== undefined)
  sync.set("session", [sessionInfo(SESSION)])
  sync.set("message", SESSION, options.entries.map((entry) => entry.info))
  for (const entry of options.entries) sync.set("part", entry.info.id, entry.parts)
  await Bun.sleep(1800)
  process.exit(0)
}

const user = userMessage("msg_user", SESSION, { agent: "work" })
const intro = turn("msg_intro", { finish: "tool-calls" })
const abortedTurns = ["msg_a1", "msg_a2", "msg_a3"].map((id) => turn(id, { error: aborted }))
const retry = turn("msg_retry", { model: "smaller-free", finish: "tool-calls" })
const errorTurns = ["msg_e1", "msg_e2"].map((id) => turn(id, { model: "smaller-free", error: rateLimited }))

await mount({
  entries: [
    { info: user, parts: [textPart("request", user, "Fix the picker")] },
    { info: intro, parts: [textPart("intro", intro, "Checking how the picker builds its list.")] },
    ...abortedTurns.map((message, index) => ({ info: message, parts: [textPart(`a${index}`, message, "")].filter(() => false) })),
    { info: retry, parts: [textPart("retry", retry, "Retrying with the smaller model.")] },
    ...errorTurns.map((message, index) => ({ info: message, parts: [textPart(`e${index}`, message, "")].filter(() => false) })),
  ],
})
