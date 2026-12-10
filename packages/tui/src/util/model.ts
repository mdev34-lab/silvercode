import type { Provider } from "@opencode-ai/sdk/v2"
import { Media } from "@opencode-ai/schema/media"

export type ModelLike =
  | {
      capabilities?: {
        input?: { image?: boolean; audio?: boolean; video?: boolean } | ReadonlyArray<string> | string[]
      }
      api?: { npm?: string }
    }
  | undefined
  | null

export function parse(value: string) {
  const [providerID, ...modelID] = value.split("/")
  return { providerID, modelID: modelID.join("/") }
}

export function index(list: Provider[] | undefined) {
  return new Map((list ?? []).map((item) => [item.id, item] as const))
}

export function get(list: Provider[] | ReadonlyMap<string, Provider> | undefined, providerID: string, modelID: string) {
  const provider =
    list instanceof Map
      ? list.get(providerID)
      : Array.isArray(list)
        ? list.find((item) => item.id === providerID)
        : undefined
  return provider?.models[modelID]
}

export function name(
  list: Provider[] | ReadonlyMap<string, Provider> | undefined,
  providerID: string,
  modelID: string,
) {
  return get(list, providerID, modelID)?.name ?? modelID
}

type Flags = { readonly image: boolean; readonly audio: boolean; readonly video: boolean }

const flags = (model: ModelLike): Flags => {
  const input: unknown = model?.capabilities?.input
  if (input === undefined || input === null) return { image: false, audio: false, video: false }
  if (Array.isArray(input))
    return {
      image: (input as readonly string[]).includes("image"),
      audio: (input as readonly string[]).includes("audio"),
      video: (input as readonly string[]).includes("video"),
    }
  const record = input as { image?: boolean; audio?: boolean; video?: boolean }
  return { image: record.image === true, audio: record.audio === true, video: record.video === true }
}

/**
 * Normalize a catalog model into the shared media `ModelLike` contract: the
 * three input flags plus the provider package that names the wire family. This
 * is the only place the two shapes meet.
 */
const mediaModel = (model: ModelLike) => ({ capabilities: { input: flags(model) }, api: { npm: model?.api?.npm } })

export function supportsVision(model: ModelLike) {
  return mediaModel(model).capabilities.input.image
}

/**
 * Effective audio-input support, the `omni` capability.
 *
 * The catalog flag alone is a claim; the provider package's media adapter has to
 * implement audio input for the route as well. Both come from the shared
 * `Media` contract, which is the same rule the request path applies — so a tag
 * never promises audio the runtime would refuse.
 */
export function supportsAudio(model: ModelLike) {
  return Media.omni(mediaModel(model))
}

/** Effective video-input support, by the same two-condition rule. */
export function supportsVideo(model: ModelLike) {
  return Media.video(mediaModel(model))
}

export type TurnModel = {
  parentID?: string
  agent?: string
  providerID?: string
  modelID?: string
  variant?: string
}

export function effectiveVariant(value?: string) {
  return value && value !== "default" ? value : undefined
}

// Decides whether an assistant turn actually ran with a different model or
// thinking effort than the previous assistant turn of the same task. The
// comparison target is the nearest earlier turn with the same parent message
// and agent, so user-message boundaries and subagent turns interleaved in
// between never produce markers and cannot hide a real switch.
export function modelSwitch(previousTurns: TurnModel[] | undefined, current: TurnModel) {
  const previous = previousTurns
    ?.filter((turn) => turn.parentID === current.parentID && turn.agent === current.agent)
    .at(-1)
  if (!previous) return undefined
  const sameModel = previous.providerID === current.providerID && previous.modelID === current.modelID
  if (sameModel && effectiveVariant(previous.variant) === effectiveVariant(current.variant)) return undefined
  return { variant: effectiveVariant(current.variant) }
}
