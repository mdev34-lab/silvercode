import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createMemo, createResource, createSignal, For, onMount, Show } from "solid-js"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useTerminalDimensions } from "../util/terminal-dimensions"

type Target = { project: string; directory: string }
const scopes = ["all", "project", "profile"] as const
type Entry = {
  id: string
  topic: string
  category: string
  scope: string
  status: string
  content: string
  updated_at: number
}
type Revision = {
  session: string
  message: string
  signal: string
  status: string
  changed_at: number
  applied: 0 | 1
  content: string
}
export type MemoryLoader = (
  input: Target & { id?: string; query?: string; scope?: (typeof scopes)[number]; recent?: boolean; page?: number },
) => Promise<{
  entries: (Entry & { uses: number })[]
  more: boolean
  detail?: { record: Entry; revisions: Revision[] }
}>

const scopeName = (scope: string) => (scope === "user" ? "Profile" : scope === "global" ? "Global" : "Project")
export function DialogMemory(props: { load: MemoryLoader; target: Target }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const term = useTerminalDimensions()
  const [recent, setRecent] = createSignal(false)
  const [scope, setScope] = createSignal(0)
  const [query, setQuery] = createSignal("")
  const [page, setPage] = createSignal(0)
  const [selection, select] = createSignal<string>()
  const [entries] = createResource(
    () => ({ ...props.target, scope: scopes[scope()], query: query(), recent: recent(), page: page() }),
    (input) => props.load(input).catch(() => undefined),
  )
  const selected = createMemo(() => entries()?.entries.find((item) => item.id === selection()) ?? entries()?.entries[0])
  const titleColumn = () => Math.max(12, Math.min(88, term().width - 2) - 29)
  const toggleOrder = () => {
    setPage(0)
    setRecent((value) => !value)
  }
  const nextScope = () => {
    setPage(0)
    setScope((value) => (value + 1) % 3)
  }
  onMount(() => dialog.setSize("large"))
  useKeyboard((event) => {
    if (!(event.ctrl && ["o", "left", "right"].includes(event.name)) && event.name !== "tab") return
    event.preventDefault()
    event.stopPropagation()
    if (event.name === "tab") return nextScope()
    if (event.name === "left") return setPage(Math.max(0, page() - 1))
    if (event.name === "right") return entries()?.more ? setPage(page() + 1) : undefined
    return toggleOrder()
  })
  return (
    <DialogSelect<string>
      title="Memory"
      placeholder="Search memories"
      skipFilter
      flat
      options={(entries()?.entries ?? []).map((entry) => ({
        title: entry.topic,
        truncateTitle: true,
        titleColumn: titleColumn(),
        value: entry.id,
        description: scopeName(entry.scope),
        footer: `${entry.uses}×`,
      }))}
      emptyView={
        <box paddingLeft={4}>
          <text fg={theme.textMuted}>
            {entries.loading
              ? "Loading memories…"
              : entries()
                ? "No matching memories"
                : "Memory is disabled or unavailable"}
          </text>
        </box>
      }
      onFilter={(value) => {
        setPage(0)
        setQuery(value)
      }}
      onMove={(item) => select(item.value)}
      onSelect={(item) => dialog.replace(() => <DialogMemoryDetail {...props} id={item.value} />)}
      listHeader={
        <box paddingLeft={4} paddingRight={4} gap={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme.info} onMouseUp={nextScope}>
              {["Project + profile", "Project only", "Profile + global"][scope()]} · Tab
            </text>
            <text fg={theme.warning} onMouseUp={toggleOrder}>
              {recent() ? "Recently updated" : "Most used"} · Ctrl+O
            </text>
          </box>
          <Show when={term().width >= 50}>
            <box flexDirection="row" paddingLeft={3}>
              <box width={titleColumn()}>
                <text fg={theme.accent}>Record</text>
              </box>
              <box flexGrow={1}>
                <text fg={theme.accent}>Scope</text>
              </box>
              <text fg={theme.accent}>In context</text>
            </box>
          </Show>
        </box>
      }
      footer={
        <box paddingLeft={3} paddingRight={3} gap={1}>
          <Show when={term().height >= 24 ? selected() : undefined}>
            {(item) => (
              <box>
                <text fg={item().status === "obsolete" ? theme.textMuted : theme.success}>
                  {item().status} · {item().category} · {item().uses}× in context
                </text>
                <text fg={theme.textMuted} truncate>
                  {item().content}
                </text>
              </box>
            )}
          </Show>
          <Show when={page() > 0 || entries()?.more}>
            <box flexDirection="row" gap={2}>
              <Show when={page() > 0}>
                <text fg={theme.info} onMouseUp={() => setPage(page() - 1)}>
                  ← Previous
                </text>
              </Show>
              <Show when={entries()?.more}>
                <text fg={theme.info} onMouseUp={() => setPage(page() + 1)}>
                  Next →
                </text>
              </Show>
            </box>
          </Show>
          <text fg={theme.textMuted}>↑ ↓ move · Enter or click for full content</text>
        </box>
      }
    />
  )
}

function DialogMemoryDetail(props: { load: MemoryLoader; target: Target; id: string }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const size = useTerminalDimensions()
  const [data] = createResource(
    () => props.id,
    (id) => props.load({ ...props.target, id }).catch(() => undefined),
  )
  let scroll: ScrollBoxRenderable | undefined
  const back = () => dialog.replace(() => <DialogMemory load={props.load} target={props.target} />)
  onMount(() => dialog.setSize("large"))
  useKeyboard((event) => {
    const key = event.name
    if (!["up", "down", "pageup", "pagedown", "home", "end", "left"].includes(key)) return
    event.preventDefault()
    event.stopPropagation()
    if (key === "left") return back()
    if (!scroll) return
    if (key === "home") return scroll.scrollTo(0)
    if (key === "end") return scroll.scrollTo(scroll.scrollHeight)
    return scroll.scrollBy(key === "up" ? -1 : key === "down" ? 1 : key === "pageup" ? -scroll.height : scroll.height)
  })
  return (
    <box paddingLeft={3} paddingRight={3} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text}>Memory details</text>
        <text fg={theme.info} onMouseUp={back}>
          ← Back
        </text>
      </box>
      <Show
        when={data()?.detail}
        fallback={<text fg={theme.textMuted}>{data.loading ? "Loading memory…" : "Memory not available"}</text>}
      >
        {(detail) => (
          <scrollbox
            ref={(value: ScrollBoxRenderable) => (scroll = value)}
            height={Math.max(3, Math.min(20, Math.floor(size().height / 2)))}
          >
            <box paddingRight={2} gap={1}>
              <text fg={theme.accent} wrapMode="word">
                {detail().record.topic}
              </text>
              <text fg={theme.textMuted} wrapMode="word">
                {scopeName(detail().record.scope)} · {detail().record.category} · {detail().record.status}
              </text>
              <text fg={theme.text} wrapMode="word">
                {detail().record.content}
              </text>
              <text fg={theme.info}>History and sources</text>
              <For each={detail().revisions}>
                {(revision) => (
                  <box gap={1}>
                    <text fg={theme.textMuted} wrapMode="word">
                      {new Date(revision.changed_at).toLocaleString()} · {revision.signal} ·{" "}
                      {revision.applied ? revision.status : "not applied"}
                      {"\n"}
                      {revision.session} / {revision.message}
                    </text>
                    <text fg={theme.text} wrapMode="word">
                      {revision.content}
                    </text>
                  </box>
                )}
              </For>
            </box>
          </scrollbox>
        )}
      </Show>
      <text fg={theme.textMuted}>↑ ↓ scroll · PgUp/PgDn · End · Esc close</text>
    </box>
  )
}
