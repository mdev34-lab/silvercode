import { createMemo, createSignal, type JSX } from "solid-js"
import { useLocal } from "../context/local"
import { map, pipe, flatMap, entries, filter, sortBy, take } from "remeda"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { createDialogProviderOptions, DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useSync } from "../context/sync"
import { useTheme } from "../context/theme"
import * as ModelHealth from "../util/model-health"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { useToast } from "../ui/toast"

function isFreeModel(providerID: string, model: { cost?: { input?: number }; name?: string }) {
  // Free indicators are provider-specific. Avoid inferring free status from zero cost alone,
  // because missing prices can also normalize to zero.
  if (providerID === "opencode") return model.cost?.input === 0
  // Pollinations' /v1/models parser appends `(free)` or `(community, free)` to the name
  // when the catalog declares the model free; zero input cost alone is not sufficient.
  return providerID === "pollinations" && /\((?:community, )?free\)$/i.test(model.name ?? "")
}

export function DialogModel(props: { providerID?: string }) {
  const local = useLocal()
  const sync = useSync()
  const dialog = useDialog()
  const { theme } = useTheme()
  const [query, setQuery] = createSignal("")

  const toast = useToast()
  const connected = useConnected()
  const providers = createDialogProviderOptions()
  const dimensions = useTerminalDimensions()

  // Title budget per row: the dialog box is 60 columns wide (capped at the
  // terminal minus 2), and each option row spends 10 columns on its own
  // chrome (row padding 3 + 3, title indent 3, gap 1 before the footer
  // cell). Whatever remains is split between the title, its description and
  // the right-aligned footer cell so long names end with an ellipsis
  // instead of clipping mid-word.
  const rowBudget = createMemo(() => Math.max(24, Math.min(60, dimensions().width - 2) - 10))
  // Never hand Locale.truncate a non-positive width: with a negative length
  // its slice(0, len - 1) counts from the end of the string, which yields a
  // title longer than the budget and reintroduces the overflow. Long
  // provider names can otherwise eat the whole budget.
  const MIN_TITLE_WIDTH = 12
  function titleWidthFor(description: string | undefined, right: string | undefined) {
    // The fixed description cell needs room for its leading column boundary.
    const descriptionWidth = description ? description.length + 2 : 0
    return Math.max(MIN_TITLE_WIDTH, rowBudget() - descriptionWidth - (right ? right.length + 1 : 0))
  }

  const hasPins = createMemo(() => local.model.favorite().length > 0)

  const options = createMemo(() => {
    const needle = query().trim()
    const showSections = (connected() || hasPins()) && !props.providerID && needle.length === 0
    const favorites = local.model.favorite()
    const recents = local.model.recent()

    function health(model: { providerID: string; modelID: string }) {
      const { status } = local.model.health(model)
      const color = {
        working: theme.success,
        degraded: theme.warning,
        failing: theme.error,
        unknown: theme.textMuted,
      }[status]
      return { status, color }
    }

    type PickerOption = {
      key: unknown
      value: { providerID: string; modelID: string }
      title: string
      description?: string
      descriptionAlign?: "right"
      category: string
      disabled?: boolean
      titleWidth: number
      footer?: JSX.Element | string
      healthStatus?: ModelHealth.HealthStatus
      onSelect: () => void
    }

    function toOptions(items: typeof favorites, category: string): PickerOption[] {
      if (!showSections) return []
      return items.flatMap((item): PickerOption[] => {
        const provider = sync.data.provider.find((provider) => provider.id === item.providerID)
        const model = provider?.models?.[item.modelID]
        // A pinned model missing from the latest provider listing stays
        // pinned: render it from its persisted display snapshot with a clear
        // gone status instead of dropping the row. Recent entries keep the
        // old behavior and disappear with the listing.
        if (!provider || !model) {
          if (category !== "Pinned") return []
          const discoveryFailed = sync.data.provider_discovery_failed?.includes(item.providerID)
          const status = discoveryFailed ? "● unavailable" : "● gone"
          // The provider name trails the title inline (muted), never in the
          // right-aligned description column: that column switches the row
          // into the two-column layout and shifts the name 3 columns right
          // of every other pinned row.
          const description = item.providerName ?? provider?.name
          return [
            {
              key: item,
              value: { providerID: item.providerID, modelID: item.modelID },
              title: item.name ?? item.modelID,
              description,
              category,
              disabled: false,
              titleWidth: titleWidthFor(description, status),
              footer: <span style={{ fg: theme.error }}>{status}</span>,
              onSelect: () => {
                // A model the provider no longer lists cannot run new turns;
                // say that instead of the generic not-valid toast.
                toast.show({
                  message: discoveryFailed
                    ? `Could not refresh the model list for ${item.providerName ?? item.providerID}`
                    : `${item.name ?? item.modelID} is no longer listed by ${item.providerName ?? item.providerID}`,
                  variant: "warning",
                  duration: 3000,
                })
              },
            },
          ]
        }
        const state = category === "Pinned" ? health({ providerID: provider.id, modelID: model.id }) : undefined
        const status = state ? `● ${state.status}` : undefined
        const description = category === "Pinned" ? undefined : provider.name
        // Health status shares this footer cell and takes precedence when available.
        const free = !state && isFreeModel(provider.id, model) ? "Free" : undefined
        return [
          {
            key: item,
            value: { providerID: provider.id, modelID: model.id },
            title: model.name ?? item.modelID,
            description,
            descriptionAlign: description ? ("right" as const) : undefined,
            category,
            disabled: provider.id === "opencode" && model.id.includes("-nano"),
            titleWidth: titleWidthFor(description, (status ?? free) || undefined),
            footer: state ? <span style={{ fg: state.color }}>{status}</span> : free,
            healthStatus: state?.status ?? "unknown",
            onSelect: () => {
              onSelect(provider.id, model.id)
            },
          },
        ]
      })
    }

    const pinnedOptions = toOptions(favorites, "Pinned")
    const favoriteOptions = [
      ...ModelHealth.sortByStatus(
        pinnedOptions.filter((option) => option.healthStatus !== undefined),
        (option) => option.healthStatus ?? "unknown",
      ),
      ...pinnedOptions.filter((option) => option.healthStatus === undefined),
    ]
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const providerOptions = pipe(
      sync.data.provider,
      sortBy(
        (provider) => provider.id !== "opencode",
        (provider) => provider.name,
      ),
      flatMap((provider) =>
        pipe(
          provider.models,
          entries(),
          filter(([_, info]) => info.status !== "deprecated"),
          filter(([_, info]) => (props.providerID ? info.providerID === props.providerID : true)),
          map(([model, info]) => {
            const description = showSections ? provider.name : undefined
            const free = isFreeModel(provider.id, info) ? "Free" : undefined
            return {
              value: { providerID: provider.id, modelID: model },
              title: info.name ?? model,
              releaseDate: info.release_date,
              description,
              descriptionAlign: description ? ("right" as const) : undefined,
              category: showSections && !props.providerID ? "All models" : connected() ? provider.name : undefined,
              disabled: provider.id === "opencode" && model.includes("-nano"),
              titleWidth: titleWidthFor(description, free),
              footer: free,
              onSelect() {
                onSelect(provider.id, model)
              },
            }
          }),
          filter((option) => {
            if (!showSections) return true
            if (
              favorites.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            if (
              recents.some(
                (item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID,
              )
            )
              return false
            return true
          }),
          (options) => sortModelOptions(options, props.providerID !== undefined),
        ),
      ),
    )

    const popularProviders = !connected()
      ? pipe(
          providers(),
          map((option) => ({
            ...option,
            category: "Popular providers",
          })),
          take(6),
        )
      : []

    if (needle) {
      return [
        ...sortModelOptions(
          fuzzysort.go(needle, providerOptions, { keys: ["title", "category"] }).map((x) => x.obj),
          false,
        ),
        ...fuzzysort.go(needle, popularProviders, { keys: ["title"] }).map((x) => x.obj),
      ]
    }

    return [...favoriteOptions, ...recentOptions, ...providerOptions, ...popularProviders]
  })

  const provider = createMemo(() =>
    props.providerID ? sync.data.provider.find((item) => item.id === props.providerID) : null,
  )

  const title = createMemo(() => {
    const value = provider()
    if (!value) return "Select model"
    return value.name
  })

  function onSelect(providerID: string, modelID: string) {
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.selected()
    if (cur === "default" || (cur && list.includes(cur))) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: connected() ? "Connect provider" : "View all providers",
          onTrigger() {
            dialog.replace(() => <DialogProvider />)
          },
        },
        {
          command: "model.dialog.favorite",
          title: "Pin",
          hidden: !connected() && !hasPins(),
          disabled: () => !local.model.ready,
          onTrigger: (option) => {
            const value = option.value
            if (typeof value === "object" && value && "providerID" in value && "modelID" in value) {
              local.model.toggleFavorite(value)
            }
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title={title()}
      current={local.model.current()}
    />
  )
}

export function sortModelOptions<T extends { footer?: string; releaseDate: string | number; title: string }>(
  options: T[],
  newestFirst: boolean,
) {
  if (newestFirst) return sortBy(options, [(option) => option.releaseDate, "desc"], (option) => option.title)
  return sortBy(
    options,
    (option) => option.footer !== "Free",
    [(option) => option.releaseDate, "desc"],
    (option) => option.title,
  )
}
