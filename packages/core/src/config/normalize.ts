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
  if (!isRecord(servers)) return input
  return {
    ...input,
    mcp: {
      ...rest,
      ...Object.fromEntries(Object.entries(servers).map(([name, value]) => [name, liftEntry(value)])),
    },
  }
}

function liftEntry(value: unknown) {
  if (!isRecord(value)) return value
  const { disabled, ...entry } = value
  if (disabled === undefined) return entry
  return { ...entry, enabled: disabled !== true }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
