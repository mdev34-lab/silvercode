import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, type Edit, findNodeAtLocation, modify, parseTree } from "jsonc-parser"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "@opencode-ai/core/v1/config/console-state"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { InstanceState } from "@/effect/instance-state"
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { RemoteAuthError } from "@opencode-ai/core/v1/config/error"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { ConfigAgent } from "./agent"
import { ConfigCommand } from "./command"
import { ConfigManaged } from "./managed"
import { ConfigParse } from "./parse"
import { liftNestedMcp } from "@opencode-ai/core/config/normalize"
import { ConfigPaths } from "./paths"
import { ConfigPlugin } from "./plugin"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
const SHELL_TOOL_SPELLINGS = ["bash", "shell"] as const

// Internal provenance for a tools-derived shell deny: the folded tools map
// keeps the canonical `shell` key and records separately that the surviving
// value came from a legacy `bash` write. Non-enumerable, so the config value
// and the wire stay canonical.
const LEGACY_SHELL_TOOL_DENY = Symbol.for("@opencode/config/legacy-shell-tool-deny")

function markLegacyShellToolDeny(tools: Record<string, boolean>): Record<string, boolean> {
  globalThis.Object.defineProperty(tools, LEGACY_SHELL_TOOL_DENY, {
    value: true,
    enumerable: false,
    configurable: true,
  })
  return tools
}

function isLegacyShellToolDeny(tools: unknown): boolean {
  if (typeof tools !== "object" || tools === null) return false
  return (tools as Record<PropertyKey, unknown>)[LEGACY_SHELL_TOOL_DENY] === true
}

function writesShellTools(tools: unknown): boolean {
  if (!isRecord(tools)) return false
  return SHELL_TOOL_SPELLINGS.some((key) => typeof tools[key] === "boolean")
}

function legacyShellToolDeny(tools: unknown): boolean {
  if (!isRecord(tools)) return false
  if (isLegacyShellToolDeny(tools)) return true
  let legacy = false
  for (const [key, value] of Object.entries(tools)) {
    if (key === "bash") legacy = value === false
    else if (key === "shell") legacy = false
  }
  return legacy
}

// #780: legacy `tools` records may spell the shell tool `bash`. Fold that key
// to `shell` in each layer before merging so the boolean resolves by layer
// order, whichever spelling a layer used. The fold also records whether the
// surviving value came from the legacy spelling; the derived permission map
// stays canonical.
function foldTools(tools: Record<string, boolean> | undefined): Record<string, boolean> | undefined {
  if (!tools || !("bash" in tools)) return tools
  const out: Record<string, boolean> = {}
  let legacyDeny = false
  for (const [key, value] of Object.entries(tools)) {
    const canonical = key === "bash" ? "shell" : key
    delete out[canonical]
    out[canonical] = value
    if (canonical === "shell") legacyDeny = key === "bash" && !value
  }
  return legacyDeny ? markLegacyShellToolDeny(out) : out
}

/** Which layer wrote the last real shell tools slot decides the merged provenance. */
function carryToolsProvenance(merged: Info, target: Info, source: Info): Info {
  const owner = writesShellTools(source.tools) ? source.tools : target.tools
  if (!legacyShellToolDeny(owner) || !isRecord(merged.tools)) return merged
  return { ...merged, tools: markLegacyShellToolDeny(merged.tools as Record<string, boolean>) }
}

/**
 * #780: the schema decode canonicalises a legacy `tools: { bash: false }` to a
 * `shell` deny, so a decoded layer can no longer tell that deny apart from an
 * explicit canonical rule. Mark the decoded permission map while the raw layer
 * still shows both spellings. The marker is internal, so map and wire stay
 * canonical.
 */
function markToolsProvenance<T>(info: T, raw: unknown): T {
  if (!isRecord(info) || !isRecord(raw)) return info
  for (const field of ["agent", "mode"] as const) {
    const rawRecords = raw[field]
    const records = info[field]
    if (!isRecord(rawRecords) || !isRecord(records)) continue
    for (const [name, rawEntry] of Object.entries(rawRecords)) {
      if (!isRecord(rawEntry)) continue
      const entry = records[name]
      if (!isRecord(entry) || !isRecord(entry.permission)) continue
      if (!legacyShellToolDeny(rawEntry.tools)) continue
      if (ConfigPermissionV1.writesShellRename(rawEntry.permission)) continue
      if (entry.permission.shell !== "deny") continue
      ConfigPermissionV1.markDerivedShellDeny(entry.permission)
    }
  }
  return info
}

function decodeConfig(data: unknown, source: string): Info {
  // A file written with MCP servers nested under `mcp.servers` still loads: the
  // configuration gates every command, so rejecting it would make the file
  // unfixable from the CLI, including by `mcp add`.
  const input = liftNestedMcp(normalizeLoadedConfig(data))
  return markToolsProvenance(ConfigParse.schema(ConfigV1.Info, input, source), input)
}

function foldRecordTools<T>(record: T): T {
  if (!isRecord(record)) return record
  let out = record
  for (const [name, entry] of Object.entries(record)) {
    if (!isRecord(entry)) continue
    const tools = foldTools(entry.tools as Record<string, boolean> | undefined)
    if (tools === entry.tools) continue
    if (out === record) out = { ...record }
    ;(out as Record<string, unknown>)[name] = { ...entry, tools }
  }
  return out
}

function foldConfigTools(config: Info): Info {
  const tools = foldTools(config.tools)
  const agent = foldRecordTools(config.agent)
  const mode = foldRecordTools(config.mode)
  if (tools === config.tools && agent === config.agent && mode === config.mode) return config
  return { ...config, tools, agent, mode }
}

// #780: an empty `bash`/`shell` pattern map writes no rule. Drop it from a
// layer before merging so it cannot replace a flat deny with `{}` or count as
// a last write for the rename pair.
function stripRecordEmptyShellRules<T>(record: T): T {
  if (!isRecord(record)) return record
  let out = record
  for (const [name, entry] of Object.entries(record)) {
    if (!isRecord(entry)) continue
    const permission = ConfigPermissionV1.stripEmptyShellRules(entry.permission)
    if (permission === entry.permission) continue
    if (out === record) out = { ...record }
    ;(out as Record<string, unknown>)[name] = { ...entry, permission }
  }
  return out
}

function stripConfigEmptyShellRules(config: Info): Info {
  const permission = ConfigPermissionV1.stripEmptyShellRules(config.permission)
  const agent = stripRecordEmptyShellRules(config.agent)
  const mode = stripRecordEmptyShellRules(config.mode)
  if (permission === config.permission && agent === config.agent && mode === config.mode) return config
  return { ...config, permission, agent, mode }
}

// Permission layering keeps the base mergeDeep contract (an overridden key
// or pattern keeps its first-written position). The one adjustment is
// #780's: `bash`/`shell` are two spellings of one permission, so their
// relative order follows last write — see
// ConfigPermissionV1.orderShellRename.
function orderRecordPermissions<T>(merged: T, source: T, target?: T): T {
  if (!isRecord(merged)) return merged
  let out = merged
  for (const [name, entry] of Object.entries(merged)) {
    if (!isRecord(entry) || !isRecord(entry.permission)) continue
    const sourcePermission = isRecord(source) && isRecord(source[name]) ? source[name].permission : undefined
    const targetPermission = isRecord(target) && isRecord(target[name]) ? target[name].permission : undefined
    const permission = ConfigPermissionV1.carryDerivedShellDeny(
      ConfigPermissionV1.orderShellRename(entry.permission, sourcePermission),
      targetPermission,
      sourcePermission,
    )
    if (permission === entry.permission) continue
    if (out === merged) out = { ...merged }
    ;(out as Record<string, unknown>)[name] = { ...entry, permission }
  }
  return out
}

function orderConfigPermissions<T>(merged: T, source: T, target?: T): T {
  if (!isRecord(merged)) return merged
  let out = merged as Record<string, unknown>
  const copy = () => {
    if (out === (merged as Record<string, unknown>)) out = { ...(merged as Record<string, unknown>) }
  }
  if (isRecord(merged.permission)) {
    const sourcePermission = isRecord(source) ? source.permission : undefined
    const permission = ConfigPermissionV1.carryDerivedShellDeny(
      ConfigPermissionV1.orderShellRename(merged.permission, sourcePermission),
      isRecord(target) ? target.permission : undefined,
      sourcePermission,
    )
    if (permission !== merged.permission) {
      copy()
      out.permission = permission
    }
  }
  for (const field of ["agent", "mode"] as const) {
    const records = orderRecordPermissions(
      merged[field],
      isRecord(source) ? source[field] : undefined,
      isRecord(target) ? target[field] : undefined,
    )
    if (records !== merged[field]) {
      copy()
      out[field] = records
    }
  }
  return out as T
}

function mergeAgentRecords<T extends object>(current: T, next: T): T {
  const source = stripRecordEmptyShellRules(next)
  return orderRecordPermissions(mergeDeep(foldRecordTools(current), foldRecordTools(source)) as T, source, current)
}

function mergeConfig(target: Info, source: Info): Info {
  const next = stripConfigEmptyShellRules(source)
  const merged = mergeDeep(foldConfigTools(target), foldConfigTools(next)) as Info
  return orderConfigPermissions(carryToolsProvenance(merged, target, next), next, target)
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPluginV1.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

type Info = ConfigV1.Info & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

export const use = serviceUse(Service)

function globalConfigFile() {
  const candidates = ["opencode.jsonc", "opencode.json", "config.json"].map((file) =>
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

// JSONC edits keep existing key positions, so applying the ordered object as a
// patch is not enough: modify() updates values in place. Swap the rename
// spellings' property text inside their existing slots, leaving other bytes alone.
function orderJsoncPermissions(input: string, source: unknown, file: string): string {
  const parsed = ConfigParse.jsonc(input, file)
  const ordered = orderConfigPermissions(parsed, source)
  if (ordered === parsed) return input
  const root = parseTree(input)
  if (!root) return input
  const edits: Edit[] = []
  const order = (path: string[]) => {
    const before = path.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), parsed)
    const after = path.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), ordered)
    if (!isRecord(before) || !isRecord(after) || before === after) return
    const spellings = (record: Record<string, unknown>) =>
      Object.keys(record).filter((key) => key === "bash" || key === "shell")
    const beforeKeys = spellings(before)
    const afterKeys = spellings(after)
    for (const [index, key] of beforeKeys.entries()) {
      const desired = afterKeys[index]
      if (key === desired) continue
      const target = findNodeAtLocation(root, [...path, key])?.parent
      const donor = findNodeAtLocation(root, [...path, desired])?.parent
      if (!target || !donor) continue
      edits.push({
        offset: target.offset,
        length: target.length,
        content: input.slice(donor.offset, donor.offset + donor.length),
      })
    }
  }
  order(["permission"])
  for (const field of ["agent", "mode"] as const) {
    const records = isRecord(parsed) ? parsed[field] : undefined
    if (!isRecord(records)) continue
    for (const name of Object.keys(records)) order([field, name, "permission"])
  }
  return applyEdits(input, edits)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
      loginOrigin: string,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      const body = yield* response.text.pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to read remote config from ${url}: ${String(error)}`))),
      )
      // An auth proxy can answer with an HTML login page at HTTP 200 (passes filterStatusOk); treat it as a re-auth error, not a decode failure.
      const contentType = (response.headers["content-type"] ?? "").toLowerCase()
      if (contentType.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body)) {
        return yield* Effect.die(new RemoteAuthError({ url: loginOrigin, remote: url }))
      }
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = decodeConfig(parsed, source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://opencode.ai/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://opencode.ai/config.json",')
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      yield* Effect.logInfo("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(text, { path: filepath }, env)
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!Flag.OPENCODE_CONFIG && !Flag.OPENCODE_CONFIG_DIR && !Flag.OPENCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://opencode.ai/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.jsonc"), env))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        // Migrate step by step so a failure is reported and never silently
        // loses data (#436): write the converted JSON before touching
        // in-memory state, and only unlink the legacy file after the write
        // landed. A failed write keeps the legacy file and leaves the
        // running process on un-migrated config, so the two never diverge.
        const migration = yield* Effect.promise(async () => {
          try {
            const mod = await import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            const { provider, model, ...rest } = mod.default
            const converted = { ...rest, $schema: "https://opencode.ai/config.json" } as Info
            if (provider && model) converted.model = `${provider}/${model}`
            const merged = mergeConfig(result, converted)
            await fsNode.writeFile(
              path.join(Global.Path.config, "config.json"),
              JSON.stringify(merged, null, 2),
            )
            return { ok: true as const, converted }
          } catch (error) {
            return { ok: false as const, error }
          }
        })
        if (migration.ok) {
          result = mergeConfig(result, migration.converted)
          const unlinkError = yield* Effect.promise(() => fsNode.unlink(legacy).then(() => undefined, (error) => error))
          if (unlinkError !== undefined) {
            yield* Effect.logWarning("legacy config migrated but the legacy file could not be removed", {
              path: legacy,
              error: String(unlinkError),
            })
          }
        } else {
          yield* Effect.logWarning("legacy config migration failed, keeping the legacy file", {
            path: legacy,
            error: String(migration.error),
          })
        }
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.logError("failed to load global config, using defaults", { error: String(error) }),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      yield* fs.ensureDir(dir)
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPluginV1.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/opencode`
            yield* Effect.logDebug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, ConfigV1.WellKnown, url)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  yield* Effect.logDebug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json, url)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://opencode.ai/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            yield* Effect.logDebug("loaded remote config from well-known", { url })
          }
        }

        const global = Object.keys(authEnv).length ? yield* loadGlobal(authEnv) : yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          // An invalid custom config file (JSONC syntax error or schema
          // mismatch) must not abort config loading: warn and fall back to
          // defaults (#434). Parse/schema failures escape loadFile as
          // defects, so recover from the full cause rather than typed errors.
          const custom = yield* loadFile(Flag.OPENCODE_CONFIG, authEnv).pipe(
            Effect.tap(() => Effect.logDebug("loaded custom config", { path: Flag.OPENCODE_CONFIG })),
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to load custom config, using defaults", {
                path: Flag.OPENCODE_CONFIG,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as({} as Info)),
            ),
          )
          yield* merge(Flag.OPENCODE_CONFIG, custom)
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files("opencode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          yield* Effect.logDebug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []

        for (const dir of directories) {
          if (dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const file of ["opencode.json", "opencode.jsonc"]) {
              const source = path.join(dir, file)
              yield* Effect.logDebug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          if (!Flag.OPENCODE_DISABLE_CONFIG_DEP_INSTALL) {
            // Bound the background install (design proposal: 60s, override with
            // OPENCODE_CONFIG_DEP_INSTALL_TIMEOUT_MS). A stalled registry install must
            // not keep waitForDependencies — and therefore plugin loading and instance
            // disposal — waiting indefinitely. Effect.timeout interrupts the install
            // fiber on expiry; Npm.reify aborts its Arborist signal on interruption and
            // releases the install lock, so the bounded fiber leaves no orphan work
            // behind. Warn-and-continue is safe here: this install only pre-seeds
            // @opencode-ai/plugin for config dirs; plugin resolution still installs and
            // reports per-plugin requirements (PluginLoader) when plugins actually load.
            const timeoutMs = Flag.OPENCODE_CONFIG_DEP_INSTALL_TIMEOUT_MS
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    // SilverCode versions are never published as @opencode-ai/plugin (a dev or dirty build
                    // version 404s and fails every start), so resolve the registry dist-tag instead.
                    version: undefined,
                  },
                ],
              })
              .pipe(
                Effect.timeout(Duration.millis(timeoutMs)),
                Effect.catchTag("TimeoutError", () =>
                  Effect.logWarning("background dependency install timed out, continuing without it", {
                    dir,
                    timeoutMs,
                  }),
                ),
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.logWarning("background dependency install failed", { dir, error: String(exit.cause) })
                    : Effect.void,
                ),
                Effect.asVoid,
                Effect.forkScoped,
              )
            deps.push(dep)
          }

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          result.agent = mergeAgentRecords(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.load(dir)))
          result.agent = mergeAgentRecords(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.loadMode(dir)))
          // Auto-discovered plugins under `.opencode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          yield* Effect.logDebug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) =>
              Effect.logDebug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              }),
            ),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ["opencode.json", "opencode.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeAgentRecords(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          try {
            const envPermission = ConfigPermissionV1.stripEmptyShellRules(JSON.parse(Flag.OPENCODE_PERMISSION))
            result.permission = mergeDeep(result.permission ?? {}, envPermission)
            if (isRecord(result.permission)) {
              result.permission = ConfigPermissionV1.orderShellRename(
                result.permission,
                envPermission,
              ) as Info["permission"]
            }
          } catch (err) {
            yield* Effect.logWarning("OPENCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermissionV1.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermissionV1.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            // #780: `tools: { bash: ... }` is the pre-rename spelling of the shell tool.
            perms[tool === "bash" ? "shell" : tool] = action
          }
          // The tools-derived `shell` slot must not park an explicit entry:
          // clear it so the base merge appends explicit entries in order.
          // An empty explicit pattern map writes no rule and must not replace
          // the derived deny.
          const explicit = ConfigPermissionV1.stripEmptyShellRules(result.permission)
          ConfigPermissionV1.clearDerivedShellRename(perms, explicit)
          // A legacy `tools: { bash: false }` deny keeps internal provenance
          // even though the map is canonical `shell`, so the ruleset builder
          // can protect it from a rename-recruited wildcard.
          const inheritedShellDeny = legacyShellToolDeny(result.tools) && perms.shell === "deny"
          const merged = mergeDeep(perms, explicit ?? {})
          result.permission =
            inheritedShellDeny && merged.shell === "deny"
              ? ConfigPermissionV1.markDerivedShellDeny(merged)
              : merged
        }

        if (!result.username) {
          try {
            result.username = os.userInfo().username || "user"
          } catch (err) {
            yield* Effect.logWarning("failed to read system username, using fallback", { err })
            result.username = "user"
          }
        }

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(FSUtil.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = path.join(dir, "config.json")
      const existing = yield* loadFile(file)
      const patch = stripConfigEmptyShellRules(writable(config))
      const merged = orderConfigPermissions(mergeDeep(writable(existing), patch), patch)
      yield* fs.writeFileString(file, JSON.stringify(merged, null, 2)).pipe(Effect.orDie)
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = stripConfigEmptyShellRules(writableGlobal(config))

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = decodeConfig(ConfigParse.jsonc(before, file), file)
        const merged = orderConfigPermissions(mergeDeep(writable(existing), patch), patch)
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileString(file, serialized).pipe(Effect.orDie)
        next = merged
      } else {
        const updated = orderJsoncPermissions(patchJsonc(before, patch), patch, file)
        next = decodeConfig(ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileString(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Auth.node, Account.node, Env.node, Npm.node, httpClient],
})

export * as Config from "./config"
