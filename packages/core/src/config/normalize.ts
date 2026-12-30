export * as ConfigNormalize from "./normalize"

/**
 * Builds from another line wrote MCP servers nested under `mcp.servers`. This
 * runtime reads `mcp` as the flat map of server name to config, so such a file
 * fails to decode — and because every command loads the configuration first,
 * the file bricks the CLI, including `mcp add`, which is the command that would
 * otherwise repair it.
 *
 * Lifting the entries before decoding keeps those files working instead of
 * making their owners hand-edit. A nested entry that used `disabled` becomes the
 * flat `enabled`, which is the same meaning under the other spelling.
 */
export function liftNestedMcp(input: unknown): unknown {
  if (!isRecord(input)) return input
  if (!isRecord(input.mcp)) return input
  const { servers, ...rest } = input.mcp
  // A server literally named `servers` is a flat entry, not a wrapper. Lifting it would
  // delete the server and hoist its fields into the mcp block, so leave the file alone.
  if (!isNestedServerMap(servers)) return input
  const lifted: Record<string, unknown> = {
    ...rest,
    ...Object.fromEntries(Object.entries(servers).map(([name, value]) => [name, liftEntry(value)])),
  }
  // v2's object-form timeout is not a v1 duration, and the point of the lift is that the
  // file loads at all: drop the setting rather than leave the CLI unable to start.
  if (lifted.timeout !== undefined && !isPositiveInt(lifted.timeout)) delete lifted.timeout
  return { ...input, mcp: lifted }
}

/**
 * True when `value` is a wrapper of server entries rather than a single server config:
 * every entry is an object declaring `type: local|remote`. An empty map counts, since
 * there is nothing a flat entry named `servers` could hold.
 */
export function isNestedServerMap(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  return Object.values(value).every((entry) => isRecord(entry) && (entry.type === "local" || entry.type === "remote"))
}

function liftEntry(value: unknown) {
  if (!isRecord(value)) return value
  const { disabled, ...entry } = value
  if (disabled === undefined) return entry
  return { ...entry, enabled: disabled !== true }
}

function isPositiveInt(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
