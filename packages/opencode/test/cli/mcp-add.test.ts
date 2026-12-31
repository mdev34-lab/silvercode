import { describe, expect } from "bun:test"
import { Effect, Exit, Schema } from "effect"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import path from "path"
import { cliIt } from "../lib/cli-process"

describe("opencode mcp add (non-interactive subprocess)", () => {
  cliIt.concurrent(
    "adds a server to a file written with the nested mcp.servers shape",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        // Another build line wrote this shape; it must load, and adding to it must
        // leave a file the schema accepts.
        const configPath = path.join(home, ".config", "opencode", "opencode.json")
        yield* Effect.promise(() =>
          Bun.write(
            configPath,
            JSON.stringify({
              $schema: "https://opencode.ai/config.json",
              mcp: { servers: { rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } } },
            }),
          ),
        )

        const added = yield* opencode.spawn(["mcp", "add", "second", "--", "echo", "hi"])
        opencode.expectExit(added, 0)

        const resolved = yield* opencode.spawn(["debug", "config"])
        opencode.expectExit(resolved, 0)
        const config = JSON.parse(resolved.stdout) as { mcp?: Record<string, unknown> }
        expect(config.mcp?.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
        expect(config.mcp?.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
      }),
    60_000,
  )

  cliIt.concurrent(
    "adding to a nested file drops a timeout v1 cannot decode instead of leaving it unloadable",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        // One shape and one spawn: this runner starves the CLI, and the loader side of the
        // timeout rule is covered by the core normalize tests.
        const configPath = path.join(home, ".config", "opencode", "opencode.json")
        yield* Effect.promise(() =>
          Bun.write(
            configPath,
            JSON.stringify({
              $schema: "https://opencode.ai/config.json",
              mcp: { timeout: { request: 5000 }, servers: { rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } } },
            }),
          ),
        )

        const added = yield* opencode.spawn(["mcp", "add", "second", "--", "echo", "hi"])
        opencode.expectExit(added, 0)

        const config = yield* Effect.promise(() => Bun.file(configPath).json())
        expect(config.mcp).not.toHaveProperty("timeout")
        expect(config.mcp.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
        expect(config.mcp.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
      }),
    60_000,
  )

  cliIt.concurrent(
    "a server literally named servers survives an add instead of being read as a wrapper",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const configPath = path.join(home, ".config", "opencode", "opencode.json")
        yield* Effect.promise(() =>
          Bun.write(
            configPath,
            JSON.stringify({
              $schema: "https://opencode.ai/config.json",
              mcp: { servers: { type: "local", command: ["npx", "-y", "roku-mcp"] } },
            }),
          ),
        )

        const added = yield* opencode.spawn(["mcp", "add", "second", "--", "echo", "hi"])
        opencode.expectExit(added, 0)

        const config = yield* Effect.promise(() => Bun.file(configPath).json())
        expect(config.mcp.servers).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
        expect(config.mcp.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
      }),
    60_000,
  )

  cliIt.concurrent(
    "the config mcp add writes is the config the runtime accepts",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const added = yield* opencode.spawn(["mcp", "add", "rokumcp", "--", "npx", "-y", "roku-mcp"])
        opencode.expectExit(added, 0)

        // The writer and the validator must agree: the file `mcp add` writes has to
        // decode against the same v1 schema the loader uses, which is the step that
        // rejected the file in the reported bug. Decoding it here keeps that property
        // without a second CLI boot, which this runner cannot afford (#968 family).
        const written = yield* Effect.promise(() =>
          Bun.file(path.join(home, ".config", "opencode", "opencode.json")).json(),
        )
        const decoded = Schema.decodeUnknownExit(ConfigV1.Info)(written)
        expect(Exit.isSuccess(decoded)).toBe(true)
        const config = written as { mcp?: Record<string, unknown> }
        expect(config.mcp?.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
        expect(config.mcp).not.toHaveProperty("servers")
      }),
    60_000,
  )

  cliIt.concurrent(
    "adds a remote server with HTTP headers",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.spawn([
          "mcp",
          "add",
          "github",
          "--url",
          "https://example.com/mcp",
          "--header",
          "Authorization=Bearer {env:GITHUB_TOKEN}",
          "--header",
          "X-Option=one=two",
        ])
        opencode.expectExit(result, 0)

        const config = yield* Effect.promise(() =>
          Bun.file(path.join(home, ".config", "opencode", "opencode.json")).json(),
        )
        expect(config.mcp.github).toEqual({
          type: "remote",
          url: "https://example.com/mcp",
          headers: {
            Authorization: "Bearer {env:GITHUB_TOKEN}",
            "X-Option": "one=two",
          },
        })
      }),
    60_000,
  )

  cliIt.concurrent(
    "adds a local server while preserving argv and environment values",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.spawn([
          "mcp",
          "add",
          "local",
          "--env",
          "API_KEY=secret",
          "--env",
          "VALUE=one=two",
          "--",
          "npx",
          "-y",
          "@example/server",
          "--label",
          "two words",
        ])
        opencode.expectExit(result, 0)

        const config = yield* Effect.promise(() =>
          Bun.file(path.join(home, ".config", "opencode", "opencode.json")).json(),
        )
        expect(config.mcp.local).toEqual({
          type: "local",
          command: ["npx", "-y", "@example/server", "--label", "two words"],
          environment: {
            API_KEY: "secret",
            VALUE: "one=two",
          },
        })
      }),
    60_000,
  )
})
