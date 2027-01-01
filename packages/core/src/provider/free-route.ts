export const freeAICoding = "auto/coding:free"
export const kiloAutoFree = "kilo-auto/free"

export function supportsPin(providerID: string, modelID: string, catalogFree?: boolean) {
  return (
    (providerID === "opencode" && catalogFree === true) ||
    (providerID === "openrouter"
      ? modelID.endsWith(":free")
      : (providerID === "freeai" && modelID === freeAICoding) || (providerID === "kilo" && modelID === kiloAutoFree))
  )
}

export function key(providerID: string, modelID: string) {
  return `${providerID}:${modelID}`
}

export function pinned(pins: readonly string[], providerID: string, modelID: string, catalogFree?: boolean) {
  // Free Mode originally persisted bare OpenRouter IDs.
  return (
    supportsPin(providerID, modelID, catalogFree) &&
    (pins.includes(key(providerID, modelID)) || (providerID === "openrouter" && pins.includes(modelID)))
  )
}

export * as FreeRoute from "./free-route"
