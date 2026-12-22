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

const routeKey = (providerID: string, modelID: string) => `${providerID}\n${modelID}`
type ModelRef = { providerID: string; modelID: string }

function isFreeModel(providerID: string, model: { cost?: { input?: number }; name?: string }) {
  if (providerID === "opencode") return model.cost?.input === 0
  return (
    providerID === "freeai" || (providerID === "pollinations" && /\((?:community, )?free\)$/i.test(model.name ?? ""))
  )
}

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
          const free = isFreeModel(provider.id, model)
          const status = health
            ? `● ${health}${free && provider.id === "freeai" ? " Free" : ""}`
            : free
              ? "Free"
              : undefined
          return [
            {
              key,
              title: model.name ?? model.id,
              provider: provider.name,
              status: disabled ? "Unavailable" : status,
              health: disabled ? undefined : health,
              disabled,
              savedOnly,
              pinned: pinned.has(key),
              recent: recent.has(key),
              releaseDate: typeof model.release_date === "string" ? model.release_date : "",
              providerID: provider.id,
              modelID: model.id,
            },
          ]
        })
      })
      .sort(
        (left, right) =>
          (props.providerID ? 0 : Number(right.status === "Free") - Number(left.status === "Free")) ||
          right.releaseDate.localeCompare(left.releaseDate) ||
          left.title.localeCompare(right.title),
      )
    return [
      ...sortByStatus(
        options.filter((row) => row.pinned),
        (row) => row.health ?? "unknown",
      ),
      ...options.filter((row) => !row.pinned),
    ]
  })
  const automatic = createMemo(
    () =>
      mode()?.candidates.map((item) => ({
        key: routeKey("openrouter", item.id),
        title: item.name,
        provider: "OpenRouter",
        status: item.ready ? ("Ready" as const) : ("Cooldown" as const),
        pinned: item.pinned,
        ttft: item.ttft,
        id: item.id,
      })) ?? [],
  )
  const current = () => local.model.current()
  const selected = () => {
    const manual = current()
    const requestedPin =
      manual?.providerID === "openrouter"
        ? automatic().find((item) => item.id === manual.modelID && item.pinned)
        : undefined
    if (requestedPin) return requestedPin.status === "Ready" ? requestedPin : undefined
    return automatic().find((item) => item.id === mode()?.automatic)
  }
  const rowRef = (row: PickerRow): ModelRef | undefined => rows().find((item) => item.key === row.key)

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
        .filter((item) => item.providerID === "openrouter")
        .map((item) => item.modelID)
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
      rows={mode()?.enabled ? automatic().filter((row) => row.id !== selected()?.id) : rows()}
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
        if (!model) return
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
