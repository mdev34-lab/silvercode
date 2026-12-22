import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { batch, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useBindings } from "../keymap"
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
type ListState = { scope: number; query: string; recent: boolean; page: number }
type ListProps = { load: MemoryLoader; target: Target }

export function DialogMemory(props: ListProps & { initial?: ListState & { selection: string } }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const term = useTerminalDimensions()
  const initial = props.initial
  const [view, setView] = createSignal<ListState>({
    scope: initial?.scope ?? 0,
    query: initial?.query ?? "",
    recent: initial?.recent ?? false,
    page: initial?.page ?? 0,
  })
  const [selection, select] = createSignal(initial?.selection)
  const [entries, setEntries] = createSignal<Awaited<ReturnType<MemoryLoader>>>()
  const [loading, setLoading] = createSignal(true)
  let request = 0
  onCleanup(() => {
    request++
  })
  function refresh({ scope, ...input }: ListState) {
    const current = ++request
    setLoading(true)
    void Promise.resolve()
      .then(() => props.load({ ...props.target, ...input, scope: scopes[scope] }))
      .catch(() => undefined)
      .then((result) => {
        if (current !== request) return
        batch(() => {
          setEntries(result)
          setLoading(false)
        })
      })
  }
  const available = () => (loading() ? undefined : entries())
  const selected = createMemo(
    () => available()?.entries.find((item) => item.id === selection()) ?? available()?.entries[0],
  )
  const titleColumn = () => Math.max(12, Math.min(88, term().width - 2) - 29)
  function update(next: Partial<ListState>) {
    const state = { ...view(), ...next }
    batch(() => {
      select(undefined)
      setView(state)
      refresh(state)
    })
  }
  const toggleOrder = () => update({ page: 0, recent: !view().recent })
  const nextScope = () => update({ page: 0, scope: (view().scope + 1) % scopes.length })
  const previous = () => {
    if (view().page > 0) update({ page: view().page - 1 })
  }
  const next = () => {
    if (available()?.more) update({ page: view().page + 1 })
  }
  onMount(() => {
    dialog.setSize("large")
    refresh(view())
  })
  useBindings(() => ({
    bindings: [
      { key: "tab", group: "Memory", desc: "Change memory scope", cmd: nextScope },
      { key: "ctrl+o", group: "Memory", desc: "Change memory order", cmd: toggleOrder },
      { key: "ctrl+left", group: "Memory", desc: "Previous memory page", cmd: previous },
      { key: "ctrl+right", group: "Memory", desc: "Next memory page", cmd: next },
    ],
  }))
  return (
    <DialogSelect<string>
      title="Memory"
      placeholder="Search memories"
      skipFilter
      flat
      preserveSelection
      current={props.initial?.selection}
      initialFilter={props.initial?.query}
      options={(available()?.entries ?? []).map((entry) => ({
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
            {loading() ? "Loading memories…" : entries() ? "No matching memories" : "Memory is disabled or unavailable"}
          </text>
        </box>
      }
      onFilter={(value) => {
        if (value !== view().query) update({ page: 0, query: value })
      }}
      onMove={(item) => select(item.value)}
      onSelect={(item) => {
        const initial = { ...view(), selection: item.value }
        const back = () =>
          dialog.replace(() => <DialogMemory load={props.load} target={props.target} initial={initial} />)
        dialog.replace(() => <DialogMemoryDetail load={props.load} target={props.target} id={item.value} back={back} />)
      }}
      listHeader={
        <box paddingLeft={4} paddingRight={4} gap={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme.info} onMouseUp={nextScope}>
              {["Project + profile", "Project only", "Profile + global"][view().scope]} · Tab
            </text>
            <text fg={theme.warning} onMouseUp={toggleOrder}>
              {view().recent ? "Recently updated" : "Most used"} · Ctrl+O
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
          <Show when={view().page > 0 || available()?.more}>
            <box flexDirection="row" gap={2}>
              <Show when={view().page > 0}>
                <text fg={theme.info} onMouseUp={previous}>
                  ← Previous
                </text>
              </Show>
              <Show when={available()?.more}>
                <text fg={theme.info} onMouseUp={next}>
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

function DialogMemoryDetail(props: ListProps & { id: string; back: () => void }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const size = useTerminalDimensions()
  const [data] = createResource(
    () => props.id,
    (id) => props.load({ ...props.target, id }).catch(() => undefined),
  )
  let scroll: ScrollBoxRenderable | undefined
  onMount(() => dialog.setSize("large"))
  useKeyboard((event) => {
    const key = event.name
    if (!["up", "down", "pageup", "pagedown", "home", "end", "left"].includes(key)) return
    event.preventDefault()
    event.stopPropagation()
    if (key === "left") return props.back()
    if (!scroll) return
    if (key === "home") return scroll.scrollTo(0)
    if (key === "end") return scroll.scrollTo(scroll.scrollHeight)
    return scroll.scrollBy(key === "up" ? -1 : key === "down" ? 1 : key === "pageup" ? -scroll.height : scroll.height)
  })
  return (
    <box paddingLeft={3} paddingRight={3} gap={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text}>Memory details</text>
        <text fg={theme.info} onMouseUp={props.back}>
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
