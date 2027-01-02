import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Database } from "bun:sqlite"
import { Store } from "../../src/memory/store"
import * as MemoryRuntime from "../../src/memory/runtime"

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url))
const root = path.dirname(path.dirname(entry))
const correction = "Não, neste projeto use espaços de largura sete para indentação."
const question = "Qual é a convenção de indentação deste projeto?"

// Spawn real independent CLI/server runtimes; the only model endpoint is loopback.
test("new runtime and model receive correction only in the same project", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "silvercode-memory-runtime-"))
  const a = path.join(home, "project-a")
  const b = path.join(home, "project-b")
  const configDir = path.join(home, "config")
  const store = path.join(home, "data", "opencode", "memory", "silvercode.sqlite")
  await Promise.all([fs.mkdir(a), fs.mkdir(b), fs.mkdir(configDir)])
  await fs.writeFile(
    path.join(a, "pass-fixture.test.ts"),
    'import { test, expect } from "bun:test"; test("positive", () => expect(1).toBe(1));',
  )
  await fs.writeFile(
    path.join(a, "fail-fixture.test.ts"),
    'import { test, expect } from "bun:test"; test("negative", () => expect(1).toBe(2));',
  )
  const turns: { model: string; user: string; memory: string; tools: string[] }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        model: string
        messages: { role: string; content: string }[]
        tools?: { function: { name: string } }[]
      }
      const user = body.messages.findLast((m) => m.role === "user")?.content ?? ""
      const memory = body.messages
        .filter((m) => m.role === "system" && m.content.includes("Silvercode local memory"))
        .map((m) => m.content)
        .join("\n")
      const title = !body.tools?.length
      if (!title)
        turns.push({ model: body.model, user, memory, tools: body.tools?.map((item) => item.function.name) ?? [] })
      const text = title
        ? "Indentation conventions"
        : memory.includes("largura sete")
          ? "SESSION RECALL: seven spaces"
          : "NO PRIOR MEMORY"
      const chunk = (delta: object, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({
          id: "memory-test",
          object: "chat.completion.chunk",
          created: 0,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`
      const shell = user.match(/^Run the (healthy|unhealthy) fixture$/u)?.[1]
      if (!title && shell && !body.messages.some((item) => item.role === "tool")) {
        const delta = {
          tool_calls: [
            {
              index: 0,
              id: `call_${shell}`,
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({
                  command: `bun test ${shell === "healthy" ? "pass-fixture" : "fail-fixture"}.test.ts`,
                  description: "Run the requested test fixture",
                }),
              },
            },
          ],
        }
        return new Response(
          chunk({ role: "assistant" }) + chunk(delta) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
          {
            headers: { "content-type": "text/event-stream" },
          },
        )
      }
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: text }) + chunk({}, "stop") + "data: [DONE]\n\n",
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  const models = Object.fromEntries(
    ["model-a", "model-b"].map((id) => [
      id,
      {
        id,
        name: id,
        attachment: false,
        reasoning: false,
        temperature: false,
        tool_call: true,
        release_date: "2025-01-01",
        limit: { context: 100_000, output: 10_000 },
        cost: { input: 0, output: 0 },
      },
    ]),
  )
  const cfg = {
    autoupdate: false,
    share: "disabled",
    tool_search: { enabled: false },
    agent: { work: { finishTool: false } },
    enabled_providers: ["fixture"],
    provider: {
      fixture: {
        id: "fixture",
        name: "Local fixture",
        env: [],
        npm: "@ai-sdk/openai-compatible",
        models,
        options: { apiKey: "fixture", baseURL: `http://127.0.0.1:${provider.port}/v1` },
      },
    },
  }
  let lastStderr = ""
  async function run(dir: string, model: string, prompt: string, memory = "on", session?: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "--conditions=browser",
        entry,
        "--pure",
        "--print-logs",
        "run",
        "--dir",
        dir,
        "--agent",
        "work",
        "--model",
        `fixture/${model}`,
        "--format",
        "json",
        ...(session ? ["--session", session] : []),
        ...prompt.split(" "),
      ],
      {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          XDG_CONFIG_HOME: configDir,
          XDG_DATA_HOME: path.join(home, "data"),
          XDG_CACHE_HOME: path.join(home, "cache"),
          XDG_STATE_HOME: path.join(home, "state"),
          OPENCODE_DB: path.join(home, "sessions.sqlite"),
          OPENCODE_TEST_HOME: home,
          OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg),
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
          SILVERCODE_MEMORY: memory,
        },
      },
    )
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
    const result = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).finally(() => clearTimeout(timer))
    if (result[2] !== 0) throw new Error(`Silvercode runtime exited ${result[2]}: ${result[1]} ${result[0]}`)
    lastStderr = result[1]
    return result[0]
  }
  try {
    expect(await run(a, "model-a", correction)).toContain("NO PRIOR MEMORY")
    expect(await run(a, "model-b", question)).toContain("SESSION RECALL: seven spaces")
    expect(await run(b, "model-b", question)).toContain("NO PRIOR MEMORY")
    expect(await run(a, "model-b", question, "off")).toContain("NO PRIOR MEMORY")
    expect(turns).toHaveLength(4)
    expect(turns.map((turn) => turn.model)).toEqual(["model-a", "model-b", "model-b", "model-b"])
    expect(turns[1].memory).toContain(correction)
    expect(turns[1].user).not.toContain("sete")
    expect(turns[1].tools.filter((tool) => tool.startsWith("memory_"))).toHaveLength(5)
    expect(turns[2].memory).toBe("")
    expect(turns[3].tools.filter((tool) => tool.startsWith("memory_"))).toEqual([])
    const sample = await run(a, "model-a", "Create a CSS color palette")
    const origin = sample
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { sessionID?: string })
      .find((row) => row.sessionID)?.sessionID
    expect(origin).toBeDefined()
    await run(a, "model-a", "LGTM!", "on", origin)
    await run(a, "model-b", "What did we learn about that CSS color palette?")
    expect(turns.at(-1)?.memory).toContain("User approved work on: Create a CSS color palette")
    const healthyOut = await run(a, "model-a", "Run the healthy fixture")
    const unhealthyOut = await run(a, "model-a", "Run the unhealthy fixture")
    const db = new Store(store)
    try {
      const records = db.search(`dir:${a}`, "pass-fixture fail-fixture")
      if (!records.some((item) => item.content.includes("pass-fixture.test.ts passed"))) {
        // TEMPORARY DIAGNOSTIC: which key holds the fixture notes, and did the runs emit a shell tool event.
        const raw = new Database(store, { readonly: true })
        try {
          const keys = raw.query("SELECT project, count(*) AS n FROM memory GROUP BY project").all() as {
            project: string
            n: number
          }[]
          const fixtureRows = raw
            .query("SELECT project, substr(content, 1, 160) AS content FROM memory WHERE content LIKE '%fixture%' LIMIT 5")
            .all() as { project: string; content: string }[]
          console.error("[memory-diagnostic] expected key:", JSON.stringify(`dir:${a}`))
          console.error("[memory-diagnostic] memory keys:", JSON.stringify(keys))
          console.error("[memory-diagnostic] fixture rows:", JSON.stringify(fixtureRows))
        } finally {
          raw.close()
        }
        for (const [label, out] of [
          ["healthy", healthyOut],
          ["unhealthy", unhealthyOut],
        ] as const) {
          const lines = out.trim().split("\n").filter(Boolean)
          const toolish = lines.filter((line) => line.includes('"tool"') || line.includes("shell"))
          console.error(`[memory-diagnostic] ${label} lines=${lines.length} toolish=${toolish.length}`)
          for (const line of toolish.slice(0, 3)) console.error(`[memory-diagnostic] ${label}:`, line.slice(0, 500))
        }
      }
      expect(records.some((item) => item.content.includes("pass-fixture.test.ts passed"))).toBe(true)
      expect(records.some((item) => item.content.includes("fail-fixture.test.ts failed"))).toBe(true)
      expect(
        records.every((item) => db.read(`dir:${a}`, item.id)?.revisions.some((entry) => entry.signal === "tool")),
      ).toBe(true)
    } finally {
      db.close()
    }
    await fs.rename(store, store + ".saved")
    await fs.mkdir(store)
    expect(await run(a, "model-b", question)).toContain("NO PRIOR MEMORY")
    expect(await run(a, "model-a", correction)).toContain("NO PRIOR MEMORY")
    expect(lastStderr).toContain("Silvercode could not save the memory")
  } finally {
    provider.stop(true)
    await fs.rm(home, { force: true, recursive: true })
  }
}, 120_000)

test("the runtime no longer turns a finished run into a memory row", () => {
  // A finished run's outcome already lives in the transcript. Every finish used to
  // store an episodic "finish <first words>" row carrying the agent-declared result,
  // which buried the notes that came from observed signals (acceptance test Dec 29:
  // three of four rows were finish noise at zero usage). Owner's decision, Dec 30:
  // stop writing them. Guard the removal so the write path cannot come back silently.
  expect(Object.keys(MemoryRuntime)).not.toContain("finalizationNote")
})
