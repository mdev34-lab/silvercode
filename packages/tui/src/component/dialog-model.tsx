import { createMemo, createResource, createSignal } from "solid-js"
import { sortBy } from "remeda"
import { useLocal } from "../context/local"
import { useProject } from "../context/project"
import { useSDK } from "../context/sdk"
import { useSync } from "../context/sync"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { DialogProvider } from "./dialog-provider"
import { DialogVariant } from "./dialog-variant"
import { ModelPicker, type PickerRow } from "./model-picker"
import { sortByStatus } from "../util/model-health"
import { FreeRoute } from "@opencode-ai/core/provider/free-route"

const routeKey = (providerID: string, modelID: string) => `${providerID}\n${modelID}`

export function DialogModel(props: { providerID?: string }) {
  const local = useLocal()
  const sync = useSync()
  const project = useProject()
  const sdk = useSDK()
  const dialog = useDialog()
  const toast = useToast()
  const [writing, setWriting] = createSignal(false)
  const location = () => ({ directory: project.instance.directory(), workspace: project.workspace.current() })
  const [mode, actions] = createResource(location, (loc) =>
    sdk.client.provider
      .freeMode(loc)
      .then((response) => response.data)
      .catch(() => undefined),
  )

  const rows = createMemo(() => {
    const pinned = new Set(local.model.favorite().map((row) => routeKey(row.providerID, row.modelID)))
    const recent = new Set(local.model.recent().map((row) => routeKey(row.providerID, row.modelID)))
    const options = sync.data.provider
      .flatMap((provider) => {
        if (props.providerID && provider.id !== props.providerID) return []
        return Object.values(provider.models).flatMap((model) => {
          const key = routeKey(provider.id, model.id)
          const disabled = provider.id === "opencode" && model.id.includes("-nano")
          const savedOnly = disabled || model.status === "deprecated"
          if (savedOnly && !pinned.has(key) && !recent.has(key)) return []
          const health = pinned.has(key)
            ? local.model.health({ providerID: provider.id, modelID: model.id }).status
            : undefined
          const free = model.catalogFree === true
          const status = health ? `● ${health}${free ? " Free" : ""}` : free ? "Free" : undefined
          return [
            {
              key,
              title: model.name ?? model.id,
              provider: provider.name,
              status: disabled ? "Unavailable" : status,
              health: disabled ? undefined : health,
              disabled,
              free,
              savedOnly,
              pinned: pinned.has(key),
              recent: recent.has(key),
              missing: false,
              discoveryFailed: false,
              releaseDate: typeof model.release_date === "string" ? model.release_date : "",
              providerID: provider.id,
              modelID: model.id,
            },
          ]
        })
      })
      .sort(
        (left, right) =>
          (props.providerID ? 0 : Number(right.free) - Number(left.free)) ||
          right.releaseDate.localeCompare(left.releaseDate) ||
          left.title.localeCompare(right.title),
      )
    // A pinned model missing from the latest listing stays pinned: render it
    // from the display snapshot saved with the pin, marked gone (or
    // unavailable when that provider's own discovery failed) instead of
    // dropping the row. Unpinning still works: the pin action only needs the
    // key, and the pin itself is still in the store.
    const listed = new Set(options.map((row) => row.key))
    const failed = new Set(sync.data.provider_discovery_failed ?? [])
    const missing = local.model
      .favorite()
      .flatMap((item) => {
        if (props.providerID && item.providerID !== props.providerID) return []
        const key = routeKey(item.providerID, item.modelID)
        if (listed.has(key)) return []
        const discoveryFailed = failed.has(item.providerID)
        return [
          {
            key,
            title: item.name ?? item.modelID,
            provider: item.providerName ?? item.providerID,
            status: discoveryFailed ? "Unavailable" : "Gone",
            health: undefined,
            disabled: false,
            free: false,
            // Not saved-only: the user pinned this model on purpose, so it
            // stays visible in the main list the way any pin does.
            savedOnly: false,
            pinned: true,
            recent: false,
            missing: true,
            discoveryFailed,
            releaseDate: "",
            providerID: item.providerID,
            modelID: item.modelID,
          },
        ]
      })
    return [
      ...sortByStatus(
        [...options.filter((row) => row.pinned), ...missing],
        (row) => row.health ?? "unknown",
      ),
      ...options.filter((row) => !row.pinned),
    ]
  })
  const automatic = createMemo(
    () =>
      mode()?.candidates.map((item) => ({
        key: routeKey(item.providerID ?? "openrouter", item.id),
        title: item.name,
        provider: item.providerName ?? "OpenRouter",
        status: item.ready ? ("Ready" as const) : ("Cooldown" as const),
        pinned: item.pinned,
        ttft: item.ttft,
        id: item.id,
        providerID: item.providerID ?? "openrouter",
        privacy:
          item.providerID === "kilo"
            ? mode()?.kiloDataCollection === "deny"
              ? "Kilo: deny collection requested"
              : "Kilo may retain or use prompts"
            : undefined,
      })) ?? [],
  )
  const catalogFree = (providerID: string, modelID: string) =>
    sync.data.provider.find((provider) => provider.id === providerID)?.models[modelID]?.catalogFree === true
  const current = () => local.model.current()
  const selected = () => {
    const manual = current()
    const pins = mode()?.pins
    if (
      manual &&
      (pins
        ? FreeRoute.pinned(pins, manual.providerID, manual.modelID, catalogFree(manual.providerID, manual.modelID))
        : automatic().some(
            (item) => item.providerID === manual.providerID && item.id === manual.modelID && item.pinned,
          ))
    ) {
      const requestedPin = automatic().find(
        (item) => item.providerID === manual.providerID && item.id === manual.modelID,
      )
      return requestedPin?.status === "Ready" ? requestedPin : undefined
    }
    return automatic().find(
      (item) => item.id === mode()?.automatic && item.providerID === (mode()?.automaticProviderID ?? "openrouter"),
    )
  }
  const rowRef = (row: PickerRow) => rows().find((item) => item.key === row.key)

  async function setMode(enabled: boolean) {
    if (writing() || mode.loading) return
    if (!mode()) {
      toast.show({ variant: "error", message: "Could not read Free Mode status from this server" })
      void actions.refetch()
      return
    }
    setWriting(true)
    try {
      const pins = local.model
        .favorite()
        .filter((item) =>
          FreeRoute.supportsPin(item.providerID, item.modelID, catalogFree(item.providerID, item.modelID)),
        )
        .map((item) => FreeRoute.key(item.providerID, item.modelID))
      const response = await sdk.client.provider.setFreeMode({ ...location(), enabled, pins })
      if (response.response.status === 409) {
        toast.show({
          variant: "error",
          message: "Could not change Free Mode. Finish any active model requests and try again.",
        })
        void actions.refetch()
        return
      }
      if (!response.data) throw response.error ?? new Error("Missing Free Mode result")
      actions.mutate(response.data)
    } catch {
      toast.show({ variant: "error", message: "Could not change Free Mode; checking current status" })
      void actions.refetch()
    } finally {
      setWriting(false)
    }
  }

  function use(row: PickerRow) {
    const model = rowRef(row)
    if (!model || model.disabled) return
    // A model the provider no longer lists cannot run new turns: say that
    // instead of switching to a route that cannot resolve.
    if (model.missing) {
      toast.show({
        message: model.discoveryFailed
          ? `Could not refresh the model list for ${model.provider}`
          : `${model.title} is no longer listed by ${model.provider}`,
        variant: "warning",
        duration: 3000,
      })
      return
    }
    local.model.set({ providerID: model.providerID, modelID: model.modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.selected()
    if (cur !== "default" && (!cur || !list.includes(cur)) && list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return (
    <ModelPicker
      rows={mode()?.enabled ? automatic().filter((row) => row.key !== selected()?.key) : rows()}
      automatic={selected()}
      automaticStats={selected()?.ttft}
      freeMode={mode()?.enabled ?? false}
      busy={mode.loading || writing()}
      modeUnavailable={!mode.loading && !mode()}
      title={
        props.providerID && !mode()?.enabled
          ? sync.data.provider.find((item) => item.id === props.providerID)?.name
          : undefined
      }
      current={current() ? routeKey(current()!.providerID, current()!.modelID) : undefined}
      toggleMode={() => void setMode(!mode()?.enabled)}
      refresh={() => {
        if (!mode.loading && !writing()) void actions.refetch()
      }}
      connect={() => dialog.replace(() => <DialogProvider />)}
      use={use}
      pin={(row) => {
        const model = rowRef(row)
        if (model) local.model.toggleFavorite({ providerID: model.providerID, modelID: model.modelID })
      }}
      stats={async (row) => {
        if (mode()?.enabled) return automatic().find((item) => item.key === row.key)?.ttft
        const model = rowRef(row)
        if (!model || model.missing) return
        return sdk.client.provider
          .ttft({ ...location(), providerID: model.providerID, modelID: model.modelID })
          .then((response) => response.data ?? undefined)
      }}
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
