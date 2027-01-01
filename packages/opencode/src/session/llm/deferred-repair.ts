/**
 * What the tool-call repair should do for a tool the request could not carry.
 *
 * A deferred tool is built and callable but was never advertised, so a model
 * calling it by name is discoverable: loading it makes the next request list
 * it and the model can retry. Two cases are not discoverable, and answering
 * them with "call it again" is a lie the model can loop on:
 *
 * - a permission-denied tool stays out of every request by rule;
 * - a tool the user disabled for this conversation (`user.tools[name] ===
 *   false`) is dropped from the request on purpose, so discovering it puts it
 *   back in front of a model that still cannot call it.
 *
 * The denied case falls through to the generic repair message. The disabled
 * case answers with the reason, so the model stops instead of retrying.
 */
export type DeferredRepairInput = {
  /** The tool name the model called. */
  name: string
  /** Whether the catalog knows this as a deferred tool. */
  deferred: boolean
  /** Whether the permission ruleset denies the tool. */
  denied: boolean
  /** Whether the user turned the tool off for this conversation. */
  disabled: boolean
}

export type DeferredRepair = { kind: "discover" } | { kind: "refuse"; message: string }

export function deferredRepair(input: DeferredRepairInput): DeferredRepair | undefined {
  if (!input.deferred) return undefined
  if (input.disabled) {
    return {
      kind: "refuse",
      message: `${input.name} is disabled for this conversation — do not call it again`,
    }
  }
  if (input.denied) return undefined
  return { kind: "discover" }
}
