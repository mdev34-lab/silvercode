// In-process tests for `mcp add`.
//
// These used to spawn the built CLI, one boot per case. On the Windows runner a
// single boot of this command takes minutes (measured: 156s for one `mcp add`,
// 140s for a sibling), so every case in this file was budget-bound rather than
// behavior-bound, and the writer's contract went unverified there. The argv
// shape yargs produces (`--url`, repeated `--env`/`--header`, and the `--`
// passthrough read as `"--"`) is passed straight to `addMcpServer`, so what
// runs here is the whole command minus the process boundary.
import { describe, expect, test } from "bun:test"
import { Exit, Schema } from "effect"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { addMcpServer } from "../../src/cli/cmd/mcp"

async function configFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-add-"))
  return path.join(dir, "opencode.json")
}

async function read(configPath: string) {
  return (await Bun.file(configPath).json()) as { mcp?: Record<string, unknown> }
}

describe("opencode mcp add (non-interactive)", () => {
  test("adds a server to a file written with the nested mcp.servers shape", async () => {
    // Another build line wrote this shape; it must load, and adding to it must
    // leave a file the schema accepts.
    const configPath = await configFile()
    await Bun.write(
      configPath,
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: { servers: { rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } } },
      }),
    )

    await addMcpServer({ name: "second", "--": ["echo", "hi"] }, configPath)

    const config = await read(configPath)
    expect(config.mcp?.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
    expect(config.mcp?.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
    expect(config.mcp).not.toHaveProperty("servers")
    expect(Exit.isSuccess(Schema.decodeUnknownExit(ConfigV1.Info)(config))).toBe(true)
  })

  test("adding to a nested file drops a timeout v1 cannot decode instead of leaving it unloadable", async () => {
    const configPath = await configFile()
    await Bun.write(
      configPath,
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: { timeout: { request: 5000 }, servers: { rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } } },
      }),
    )

    await addMcpServer({ name: "second", "--": ["echo", "hi"] }, configPath)

    const config = await read(configPath)
    expect(config.mcp).not.toHaveProperty("timeout")
    expect(config.mcp?.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
    expect(config.mcp?.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
  })

  test("a server literally named servers survives an add instead of being read as a wrapper", async () => {
    const configPath = await configFile()
    await Bun.write(
      configPath,
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: { servers: { type: "local", command: ["npx", "-y", "roku-mcp"] } },
      }),
    )

    await addMcpServer({ name: "second", "--": ["echo", "hi"] }, configPath)

    const config = await read(configPath)
    expect(config.mcp?.servers).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
    expect(config.mcp?.second).toMatchObject({ type: "local", command: ["echo", "hi"] })
  })

  test("the config mcp add writes is the config the runtime accepts", async () => {
    const configPath = await configFile()

    await addMcpServer({ name: "rokumcp", "--": ["npx", "-y", "roku-mcp"] }, configPath)

    // The writer and the validator must agree: the file `mcp add` writes has to
    // decode against the same v1 schema the loader uses, which is the step that
    // rejected the file in the reported bug.
    const written = await read(configPath)
    const decoded = Schema.decodeUnknownExit(ConfigV1.Info)(written)
    expect(Exit.isSuccess(decoded)).toBe(true)
    expect(written.mcp?.rokumcp).toMatchObject({ type: "local", command: ["npx", "-y", "roku-mcp"] })
    expect(written.mcp).not.toHaveProperty("servers")
  })

  test("adds a remote server with HTTP headers", async () => {
    const configPath = await configFile()

    await addMcpServer(
      {
        name: "github",
        url: "https://example.com/mcp",
        header: ["Authorization=Bearer {env:GITHUB_TOKEN}", "X-Option=one=two"],
      },
      configPath,
    )

    const config = await read(configPath)
    expect(config.mcp?.github).toEqual({
      type: "remote",
      url: "https://example.com/mcp",
      headers: {
        Authorization: "Bearer {env:GITHUB_TOKEN}",
        "X-Option": "one=two",
      },
    })
  })

  test("adds a local server while preserving argv and environment values", async () => {
    const configPath = await configFile()

    await addMcpServer(
      {
        name: "local",
        env: ["API_KEY=secret", "VALUE=one=two"],
        "--": ["npx", "-y", "@example/server", "--label", "two words"],
      },
      configPath,
    )

    const config = await read(configPath)
    expect(config.mcp?.local).toEqual({
      type: "local",
      command: ["npx", "-y", "@example/server", "--label", "two words"],
      environment: {
        API_KEY: "secret",
        VALUE: "one=two",
      },
    })
  })

  test("rejects argument sets that cannot describe a server, and writes nothing", async () => {
    const cases: Array<[string, Parameters<typeof addMcpServer>[0]]> = [
      ["a URL with no name", { url: "https://example.com/mcp" }],
      ["a command with no name", { "--": ["echo", "hi"] }],
      ["both a URL and a command", { name: "both", url: "https://example.com/mcp", "--": ["echo", "hi"] }],
      ["neither a URL nor a command", { name: "neither" }],
      ["an unparseable URL", { name: "bad", url: "not a url" }],
      ["--env on a remote server", { name: "remote", url: "https://example.com/mcp", env: ["A=1"] }],
      ["--header on a local server", { name: "local", header: ["A=1"], "--": ["echo", "hi"] }],
      ["an entry without a value", { name: "local", "--": ["echo"], env: ["NOVALUE"] }],
    ]

    for (const [label, args] of cases) {
      const configPath = await configFile()
      await expect(addMcpServer(args, configPath), label).rejects.toThrow()
      expect(await Bun.file(configPath).exists()).toBe(false)
    }
  })
})
