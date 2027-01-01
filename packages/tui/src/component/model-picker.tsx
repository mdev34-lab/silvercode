import { MouseButton, TextAttributes, type InputRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import * as fuzzysort from "fuzzysort"
import { batch, createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js"
import { selectedForeground, useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { Locale } from "../util/locale"
import { displaySlice, promptOffsetWidth } from "../prompt/display"
import { useTerminalDimensions } from "../util/terminal-dimensions"

export type PickerRow = {
  key: string
  title: string
  provider: string
  status?: string
  privacy?: string
  health?: "working" | "unknown" | "degraded" | "failing"
  pinned?: boolean
  recent?: boolean
  savedOnly?: boolean
}
export type PickerStats = { latest: number; median: number; samples: number }
const tabs = ["All models", "Pinned", "Recent"] as const
const bold = TextAttributes.BOLD

function truncate(text: string, columns: number) {
  return promptOffsetWidth(text) > columns ? `${displaySlice(text, 0, columns - 1)}…` : text
}

function right(text: string, columns: number) {
  return " ".repeat(Math.max(0, columns - promptOffsetWidth(text))) + text
}

export function ModelPicker(props: {
  rows: PickerRow[]
  freeMode: boolean
  automatic?: PickerRow
  automaticStats?: PickerStats
  busy?: boolean
  modeUnavailable?: boolean
  title?: string
  current?: string
  toggleMode: () => void
  refresh: () => void
  connect: () => void
  use: (row: PickerRow) => void
  pin: (row: PickerRow) => void
  stats: (row: PickerRow) => Promise<PickerStats | undefined>
}) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const dims = useTerminalDimensions()
  dialog.setSize("terminal-picker")
  const width = () => Math.min(88, dims().width)
  const height = () => Math.min(18, dims().height)
  const [query, setQuery] = createSignal("")
  const [tab, setTab] = createSignal(0)
  const [view, setView] = createSignal<PickerRow>()
  const [focus, setFocus] = createSignal<"search" | "mode" | "tabs" | "list">("search")
  const [selected, setSelected] = createSignal(props.current)
  const [start, setStart] = createSignal(0)
  const [stats] = createResource(view, (row) => props.stats(row).catch(() => undefined))
  // "No free model available" is for a catalog with nothing in it. A route that is
  // merely cooling down after a refusal is still a route the user can see and wait
  // on, and hiding it makes the list look like it lost models it still has.
  const unavailable = () => props.freeMode && !props.busy && !props.automatic && props.rows.length === 0
  const visibleRows = createMemo(() => {
    const q = query().trim()
    const rows = props.rows.filter(
      (row) => props.freeMode || (tab() === 0 ? !row.savedOnly : tab() === 1 ? row.pinned : row.recent),
    )
    if (!q) return rows
    if (props.freeMode)
      return rows.filter((row) => `${row.title} ${row.provider}`.toLocaleLowerCase().includes(q.toLocaleLowerCase()))
    return fuzzysort.go(q, rows, { keys: ["title", "provider"] }).map((result) => result.obj)
  })
  const first = () => (props.freeMode || height() < 14 ? 6 : 7)
  const capacity = createMemo(() => Math.max(1, height() - 3 - first()))
  const index = createMemo(() =>
    Math.max(
      0,
      visibleRows().findIndex((row) => row.key === selected()),
    ),
  )
  const active = () => visibleRows()[index()] ?? props.automatic
  const maxStart = () => Math.max(0, visibleRows().length - capacity())
  const effectiveStart = () => Math.min(start(), maxStart())
  const windowRows = () => visibleRows().slice(effectiveStart(), effectiveStart() + capacity())
  const hasCounter = () => visibleRows().length > capacity()
  let search: InputRenderable | undefined
  onCleanup(
    dialog.interceptEscape(() => {
      if (!view()) return false
      setView(undefined)
      return true
    }),
  )
  createEffect(
    on(
      () => props.freeMode,
      () => {
        setQuery("")
        setView(undefined)
        setStart(0)
        setSelected(undefined)
        setFocus("search")
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    if (focus() === "search" && !view() && !unavailable()) search?.focus()
    else search?.blur()
  })
  // Keep keyboard selection in view without subscribing to the wheel's viewport offset.
  createEffect(on([index, capacity], ([target]) => reveal(target)))

  function reveal(target: number) {
    const offset = effectiveStart()
    if (target < offset) setStart(target)
    else if (target >= offset + capacity()) setStart(target - capacity() + 1)
  }

  function move(delta: number) {
    const target = Math.max(0, Math.min(visibleRows().length - 1, index() + delta))
    const item = visibleRows()[target]
    if (!item) return
    setSelected(item.key)
    reveal(target)
  }

  function scroll(delta: number) {
    setStart(Math.max(0, Math.min(maxStart(), effectiveStart() + delta)))
  }

  function chooseTab(value: number) {
    batch(() => {
      setTab((value + tabs.length) % tabs.length)
      setSelected(undefined)
      setStart(0)
    })
  }

  function inspect(row: PickerRow | undefined) {
    if (row) setView(row)
  }

  function activate() {
    if (props.busy) return
    if (focus() === "mode") return props.toggleMode()
    if (unavailable()) return props.refresh()
    if (focus() === "tabs") return setFocus("list")
    const row = active()
    if (!row) return
    if (props.freeMode) return inspect(row)
    props.use(row)
  }

  useKeyboard((event) => {
    const shortcut =
      event.ctrl && event.name === "a" && !props.freeMode && !view()
        ? props.connect
        : event.ctrl && event.name === "f" && !props.freeMode && !view()
          ? () => {
              const row = active()
              if (row) props.pin(row)
            }
          : undefined
    const act = view()
      ? event.name === "left"
        ? () => setView(undefined)
        : undefined
      : event.name === "tab"
        ? () => {
            const sequence = unavailable()
              ? (["list", "mode"] as const)
              : props.freeMode
                ? (["search", "list", "mode"] as const)
                : (["search", "list", "tabs", "mode"] as const)
            const current = sequence.findIndex((item) => item === focus())
            setFocus(sequence[(current + (event.shift ? -1 : 1) + sequence.length) % sequence.length]!)
          }
        : event.name === "return"
          ? activate
          : event.name === "up"
            ? () => move(-1)
            : event.name === "down"
              ? () => move(1)
              : event.name === "pageup"
                ? () => move(-capacity())
                : event.name === "pagedown"
                  ? () => move(capacity())
                  : focus() === "tabs" && event.name === "left"
                    ? () => chooseTab(tab() - 1)
                    : focus() === "tabs" && event.name === "right"
                      ? () => chooseTab(tab() + 1)
                      : event.name === "right" && (props.freeMode || focus() !== "search" || query() === "")
                        ? () => inspect(active())
                        : shortcut
    if (!act) return
    event.preventDefault()
    event.stopPropagation()
    act()
  })

  const mode = () =>
    props.modeUnavailable
      ? "Mode unavailable"
      : props.busy
        ? "Checking mode…"
        : `Free Mode ${props.freeMode ? "on" : "off"}`
  const footer = () =>
    view()
      ? "Esc Back"
      : unavailable()
        ? "Enter Check again  Tab Focus  Esc Close"
        : props.freeMode
          ? "Enter Details  Tab Focus  Esc Close"
          : width() >= 64
            ? "Enter Use  → Details  Tab Focus  Esc Close  Ctrl+A Connect"
            : "Enter Use  → Details  Tab Focus  Esc Close"
  const duration = (ms: number) => Locale.duration(Math.round(ms))

  return (
    <box height={height()} width={width()} overflow="hidden">
      <box height={1} flexShrink={0} />
      <box flexDirection="row" justifyContent="space-between" paddingX={2} height={1} flexShrink={0}>
        <text fg={theme.text} attributes={bold} wrapMode="none">
          {truncate(view()?.title ?? props.title ?? "Select model", Math.max(1, width() - 23))}
        </text>
        <text
          attributes={bold}
          fg={focus() === "mode" && !view() ? theme.primary : props.freeMode ? theme.success : theme.textMuted}
          onMouseUp={() => {
            if (!view()) props.toggleMode()
          }}
          wrapMode="none"
        >
          {mode()}
        </text>
      </box>
      <Show
        when={view()}
        fallback={
          <Show
            when={!unavailable()}
            fallback={
              <box paddingX={2} paddingTop={1} flexGrow={1}>
                <text fg={theme.warning} attributes={bold}>
                  No free model available
                </text>
                <text fg={theme.textMuted}>No inference request sent</text>
                <box height={1} />
                <box backgroundColor={theme.primary} onMouseUp={props.refresh}>
                  <text attributes={bold} fg={selectedForeground(theme)}>
                    › Check again
                  </text>
                </box>
              </box>
            }
          >
            <Show when={props.freeMode}>
              <box paddingX={2} height={1} flexDirection="row" justifyContent="space-between">
                <text attributes={bold} fg={theme.success} wrapMode="none" onMouseUp={() => inspect(props.automatic)}>
                  {truncate(
                    `Auto: ${props.automatic?.title ?? (props.busy ? "Checking…" : "None")}`,
                    Math.max(1, width() - 24),
                  )}
                </text>
                <Show when={width() >= 64 && props.automaticStats}>
                  {(value) => <text fg={theme.textMuted}>Median TTFT {duration(value().median)}</text>}
                </Show>
              </box>
            </Show>
            <box height={1} flexShrink={0} paddingX={2}>
              <Show when={props.automatic?.privacy}>
                {(privacy) => (
                  <text fg={theme.textMuted} wrapMode="none">
                    {truncate(privacy(), Math.max(1, width() - 4))}
                  </text>
                )}
              </Show>
            </box>
            <box marginX={1} paddingX={1} height={1} flexShrink={0} backgroundColor={theme.backgroundElement}>
              <input
                ref={(item) => {
                  search = item
                  if (focus() === "search") item.focus()
                }}
                value={query()}
                placeholder={props.freeMode ? "Search eligible models" : "Search model or provider"}
                backgroundColor={theme.backgroundElement}
                focusedBackgroundColor={theme.backgroundElement}
                textColor={theme.text}
                focusedTextColor={theme.text}
                placeholderColor={theme.textMuted}
                onMouseDown={() => setFocus("search")}
                onInput={(value) =>
                  batch(() => {
                    setQuery(value)
                    setSelected(undefined)
                    setStart(0)
                  })
                }
              />
            </box>
            <box height={1} flexShrink={0} />
            <Show when={!props.freeMode}>
              <box gap={3} paddingX={2} height={1} flexShrink={0} flexDirection="row">
                <For each={tabs}>
                  {(label, i) => (
                    <text
                      fg={i() === tab() ? theme.primary : theme.textMuted}
                      attributes={i() === tab() ? bold : 0}
                      onMouseUp={() => {
                        chooseTab(i())
                        setFocus("tabs")
                      }}
                    >
                      {label}
                    </text>
                  )}
                </For>
              </box>
              <Show when={height() >= 14}>
                <box height={1} flexShrink={0} />
              </Show>
            </Show>
            <box
              flexGrow={1}
              flexShrink={1}
              overflow="hidden"
              onMouseScroll={(event) => {
                if (event.scroll?.direction === "up") scroll(-1)
                if (event.scroll?.direction === "down") scroll(1)
              }}
            >
              <Show
                when={windowRows().length > 0}
                fallback={
                  <Show
                    when={!props.freeMode && tab() === 0 && !props.rows.some((row) => !row.savedOnly)}
                    fallback={
                      <text fg={theme.textMuted} marginLeft={2}>
                        No matching models
                      </text>
                    }
                  >
                    <text fg={theme.primary} marginLeft={2} onMouseUp={props.connect}>
                      Connect a provider
                    </text>
                  </Show>
                }
              >
                <For each={windowRows()}>
                  {(row) => {
                    const picked = () => active()?.key === row.key
                    const foreground = () => (picked() ? selectedForeground(theme) : theme.text)
                    const providerWidth = () => (width() >= 80 ? 18 : width() >= 54 ? 14 : 0)
                    const statusWidth = () =>
                      row.health && row.status?.endsWith(" Free")
                        ? 15
                        : row.health
                          ? 10
                          : row.status === "Unavailable"
                            ? 11
                            : 9
                    const statusColor = () =>
                      row.status === "Cooldown" || row.health === "degraded"
                        ? theme.warning
                        : row.health === "failing"
                          ? theme.error
                          : row.health === "unknown" || row.status === "Pinned"
                            ? theme.textMuted
                            : theme.success
                    return (
                      <box
                        height={1}
                        flexShrink={0}
                        flexDirection="row"
                        marginX={1}
                        paddingX={1}
                        backgroundColor={picked() ? theme.primary : undefined}
                        onMouseUp={(event) => {
                          setSelected(row.key)
                          setFocus("list")
                          if (props.freeMode || event.button === MouseButton.RIGHT) inspect(row)
                          else props.use(row)
                        }}
                      >
                        <text width={2} fg={foreground()}>
                          {picked() ? "›" : " "}
                        </text>
                        <text
                          flexGrow={1}
                          flexShrink={1}
                          wrapMode="none"
                          fg={foreground()}
                          attributes={picked() ? bold : 0}
                        >
                          {truncate(row.title, Math.max(1, width() - providerWidth() - statusWidth() - 7))}
                        </text>
                        <Show when={providerWidth() > 0}>
                          <text width={providerWidth()} fg={picked() ? foreground() : theme.textMuted} wrapMode="none">
                            {right(truncate(row.provider, providerWidth() - 1), providerWidth() - 1)}
                          </text>
                        </Show>
                        <text width={statusWidth()} wrapMode="none" fg={picked() ? foreground() : statusColor()}>
                          {(row.status ?? "").padStart(statusWidth())}
                        </text>
                      </box>
                    )
                  }}
                </For>
              </Show>
            </box>
            <box height={1} paddingX={2} flexShrink={0} alignItems="flex-end">
              <Show when={hasCounter()}>
                <text fg={theme.textMuted}>
                  {effectiveStart() + 1}-{effectiveStart() + windowRows().length} / {visibleRows().length}
                </text>
              </Show>
            </box>
          </Show>
        }
      >
        {(row) => (
          <box flexGrow={1} paddingX={2}>
            <box flexDirection="row" gap={2} height={1}>
              <text fg={theme.textMuted}>{row().provider}</text>
              <Show when={row().status === "Free" || props.freeMode}>
                <text fg={theme.success} attributes={bold}>
                  Free
                </text>
              </Show>
            </box>
            <box height={1}>
              <Show when={row().privacy}>
                {(privacy) => (
                  <text fg={theme.textMuted} wrapMode="none">
                    {truncate(privacy(), Math.max(1, width() - 4))}
                  </text>
                )}
              </Show>
            </box>
            <text attributes={bold} fg={theme.text}>
              Time to first token
            </text>
            <For
              each={
                [
                  ["Latest", stats()?.latest],
                  ["Median", stats()?.median],
                  ["Local samples", stats()?.samples],
                ] as const
              }
            >
              {([label, value]) => (
                <box flexDirection="row" justifyContent="space-between" height={1}>
                  <text fg={theme.textMuted}>{label}</text>
                  <text attributes={bold} fg={theme.text}>
                    {value === undefined ? "–" : label === "Local samples" ? value : duration(value)}
                  </text>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
      <box height={1} paddingX={2} flexShrink={0}>
        <text
          fg={theme.textMuted}
          wrapMode="none"
          onMouseUp={() => {
            if (view()) setView(undefined)
          }}
        >
          {truncate(footer(), Math.max(1, width() - 4))}
        </text>
      </box>
      <box height={1} flexShrink={0} />
    </box>
  )
}
