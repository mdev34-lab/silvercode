import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "fs"
import path from "path"
import os from "os"
import { Store, type Note, type Source } from "../../src/memory/store"
import { feedback, technical } from "../../src/memory/learning"
import { budgets, recall, RecallDrain } from "../../src/memory/recall"

const disposers: Array<() => void> = []
afterEach(() => {
  for (const done of disposers.splice(0).reverse()) done()
})

function open(filename = ":memory:") {
  const store = new Store(filename)
  disposers.push(() => store.close())
  return store
}

const source = (message: string, signal: Source["signal"] = "user"): Source => ({
  session: "original",
  message,
  signal,
})
const note = (message: string, change: Partial<Note> = {}): Note => ({
  category: "preference",
  scope: "project",
  topic: "formatação», indentação",
  content: "Use espaços para indentação.",
  source: source(message),
  ...change,
})

const task = (project = "a", session = "new", text = "Revise a indentação do arquivo") => ({
  project,
  session,
  task: text,
  visible: "",
})

describe("native memory", () => {
  test("survives close and restart on disk; V1 passes no provider or model identity", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "silver-memory-"))
    disposers.push(() => rmSync(dir, { recursive: true, force: true }))
    const filename = path.join(dir, "memory.db")
    const first = new Store(filename)
    const saved = first.save("a", note("one"))
    first.close()
    const second = open(filename)
    expect(second.read("a", saved.id)?.revisions[0].session).toBe("original")
    expect(second.search("a", "indentacao")[0].id).toBe(saved.id)
    expect(recall(second, task())).toContain("Use espaços para indentação")
  })

  test("strict scope on direct access, full text, mutation, and passive context", () => {
    const store = open()
    const a = store.save("a", note("one"))
    const baseline = store.save("a", note("two", { scope: "user", content: "Use short subject lines." }))
    expect(store.read("b", a.id)).toBeUndefined()
    expect(() => store.update("b", a.id, "Other", source("three"))).toThrow("not found")
    expect(() => store.archive("b", a.id, source("three"))).toThrow("not found")
    expect(store.search("b", 'indentacao OR "*"').map((item) => item.id)).toEqual([baseline.id])
    expect(recall(store, task("b"))).not.toContain("espaços")
    expect(recall(store, task("b"))).toContain("short subject lines")
  })

  test("feedback replacement, replay idempotence and reinforcement preserve provenance", () => {
    const store = open()
    const first = feedback({ text: "Não, neste projeto use tabs para indentação.", source: source("one") })!
    const second = feedback({ text: "Não, neste projeto use espaços para indentação.", source: source("two") })!
    const a = store.save("a", first)
    const b = store.save("a", second)
    expect(b.id).toBe(a.id)
    expect(store.save("a", second).evidence).toBe(1)
    expect(store.save("a", { ...second, source: source("three") }).status).toBe("reinforced")
    expect(store.read("a", a.id)?.revisions.map((item) => item.message)).toEqual(["three", "two", "one"])
    expect(store.search("a", "tabs")).toEqual([])
    expect(recall(store, task())).toContain("espaços")
    expect(recall(store, task())).not.toContain("use tabs")
  })

  test("rejects obvious secrets, keeps inferred conflicts as unpublished history, and archives", () => {
    const store = open()
    const a = store.save("a", note("one"))
    expect(() => store.save("a", note("bad", { content: "api_key=abc12345" }))).toThrow("sensitive")
    const current = store.update("a", a.id, "Replace indentation with tabs", source("two", "agent"))
    expect(current.content).toBe(a.content)
    expect(store.read("a", a.id)?.revisions[0].applied).toBe(0)
    store.archive("a", a.id, source("three", "agent"))
    expect(store.search("a", "indentacao")).toEqual([])
    expect(recall(store, task())).toBeUndefined()
    expect(store.read("a", a.id)?.record.status).toBe("obsolete")
  })

  test("retrieval budget, stable tiers, current-transcript and same-session duplicate suppression", () => {
    const store = open()
    for (let i = 0; i < 30; i++)
      store.save(
        "a",
        note(String(i), { scope: "user", topic: `rule ${i}`, content: `Important ${i}: ${"ção".repeat(55)}` }),
      )
    const text = recall(store, task())!
    expect(Buffer.byteLength(text.split("Baseline:\n")[1])).toBeLessThanOrEqual(budgets.baseline)
    const experienced = technical({ suite: "bun test memory", outcome: "passed", source: source("tool") })!
    store.save("a", experienced)
    expect(recall(store, task("a", "new", "fix memory"))).toContain("bun test memory passed")
    expect(recall(store, task("a", "original", "fix memory"))).not.toContain("bun test memory passed")
    expect(recall(store, { ...task("a", "new", "fix memory"), visible: experienced.content })).not.toContain(
      "bun test memory passed",
    )
  })

  test("contextual approvals only; browser complaints can yield a scoped action", () => {
    expect(
      feedback({ text: "ok", source: source("one"), work: { request: "Render a chart", tools: [] } }),
    ).toBeUndefined()
    expect(feedback({ text: "LGTM", source: source("one") })).toBeUndefined()
    const approved = feedback({
      text: "LGTM!",
      source: source("one"),
      work: { request: "Render a chart", tools: ["write", "bash"], tests: "passed" },
    })!
    expect(approved).toMatchObject({ scope: "project", category: "episodic" })
    expect(approved.content).toContain("Render a chart. Recorded tools: write, bash")
    const complaint = feedback({
      text: "Você abriu muitas abas e travou o navegador.",
      source: source("two"),
      work: { request: "Research CSS", tools: [] },
    })!
    expect(complaint.content).toContain("reuse existing tabs")
    expect(feedback({ text: "How should I use tabs or spaces?", source: source("three") })).toBeUndefined()
  })
})

test("usage is once per real turn, scoped, pageable and deleted with the record", () => {
  const store = open()
  const popular = store.save("a", note("one", { topic: "Portuguese policy" }))
  store.markUsed("a", "first", [popular.id, popular.id])
  store.markUsed("a", "first", [popular.id])
  store.markUsed("b", "second", [popular.id])
  expect(store.list("a", { query: "portu" }).entries[0].uses).toBe(1)
  expect(store.list("b").entries).toEqual([])
  for (let index = 0; index < 62; index++) store.save("a", note(`n${index}`, { topic: `extra ${index}` }))
  expect(store.list("a").more).toBe(true)
  expect(store.list("a", { page: 1 }).entries).toHaveLength(3)
  expect(store.list("a", { scope: "profile" }).entries).toEqual([])
  expect(store.purge("a", popular.id)).toMatchObject({ purged: true })
  expect(store.read("a", popular.id)).toBeUndefined()
  expect(store.search("a", "portuguese")).toEqual([])
})

test("opt-in hybrid ranking finds a non-lexical match, preserves isolation, and fails open", async () => {
  const { search } = await import("../../src/memory/semantic")
  const store = open()
  const related = store.save("a", note("one", { content: "Configuração de recuo com espaços." }))
  store.save("b", note("two", { content: "Recuo com tabulação." }))
  const lexical = store.save(
    "a",
    note("three", { topic: "levantamento", content: "Use o comando de levantamento de dados." }),
  )
  const embedding = Promise.resolve(async (texts: string[]) =>
    texts.map((text) => (/recuo|nested/i.test(text) ? [1, 0] : [0, 1])),
  )
  expect(store.search("a", "nested")).toEqual([])
  expect((await search(store, "a", "nested", {}, embedding)).map((item) => item.id)).toEqual([related.id])
  expect(
    (await search(store, "a", "levantamento", {}, Promise.reject(Error("unavailable")))).map((item) => item.id),
  ).toEqual([lexical.id])
  store.archive("a", related.id, source("four"))
  expect(await search(store, "a", "nested", {}, embedding)).toEqual([])
})

test("one-off corrections stay unconfirmed and repo preferences never become a profile baseline", () => {
  const store = open()
  const cases = [
    "No, always use tabs in this file.",
    "No, use spaces for indentation.",
    "Não, use tabs na tarefa de hoje.",
    "I prefer tabs for indentation in this file.",
    "I prefer spaces in styles.ts.",
  ]
  for (const [index, text] of cases.entries()) {
    const parsed = feedback({ text, source: source(`local ${index}`) })!
    expect(store.save("a", parsed).status).toBe("observed")
  }
  expect(recall(store, task("a"))).toBeUndefined()
  for (const [index, text] of [
    "I prefer tabs for indentation for this repo.",
    "Prefiro espaços para indentação neste repositório.",
  ].entries()) {
    const parsed = feedback({ text, source: source(`repo ${index}`) })!
    expect(parsed.scope).toBe("project")
    expect(store.save("a", parsed).status).toBe("confirmed")
  }
  expect(recall(store, task("a"))).toContain("Prefiro espaços")
  expect(recall(store, task("b"))).toBeUndefined()
  const current = feedback({ text: "I prefer using commas for the current repo.", source: source("current") })!
  expect(current.scope).toBe("project")
  store.save("a", current)
  expect(recall(store, task("b"))).toBeUndefined()
})

test("a hung embedding uses only one underlying call and does not retry after deadline", async () => {
  const { search } = await import("../../src/memory/semantic")
  const store = open()
  const saved = store.save("a", note("one", { topic: "tests" }))
  let calls = 0
  let complete!: (value: number[][]) => void
  const pending = new Promise<number[][]>((resolve) => {
    complete = resolve
  })
  const embed = Promise.resolve(async () => {
    calls++
    return pending
  })
  const results = await Promise.all([
    search(store, "a", "tests", {}, embed),
    search(store, "a", "tests", {}, embed),
    search(store, "a", "tests", {}, embed),
  ])
  expect(results.map((list) => list[0].id)).toEqual([saved.id, saved.id, saved.id])
  expect(calls).toBe(1)
  complete([
    [1, 0],
    [1, 0],
  ])
  await pending
  expect((await search(store, "a", "tests", {}, embed))[0].id).toBe(saved.id)
  expect(calls).toBe(1)
})

test("actual configured local backend waits for eligible lexical access and fails open", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "silver-memory-embed-"))
  const module = path.join(dir, "unavailable.mjs")
  const marker = path.join(dir, "opened")
  await Bun.write(
    module,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'opened'); throw Error('offline fixture failed')`,
  )
  const env = { ...process.env, SILVERCODE_MEMORY_TRANSFORMERS_MODULE: module, SILVERCODE_MEMORY_MODEL_DIR: dir }
  try {
    const code = `import { Store } from './src/memory/store'; import { search } from './src/memory/semantic'; const s=new Store(':memory:'); const mode=process.argv[1]; if(mode==='broken')s.close(); else s.save('p',{category:'semantic',scope:'project',topic:'fixture',content:'fixture',source:{session:'s',message:'m',signal:'user'}}); try { const result=await search(s,'p',mode==='blank'?' ':'fixture'); if(mode==='eligible' && result.length!==1) throw Error('lexical result missing'); } catch(e) { if(mode!=='broken')throw e; } await Bun.sleep(50);`
    for (const mode of ["blank", "broken", "eligible"]) {
      const result = Bun.spawnSync([process.execPath, "-e", code, mode], {
        cwd: path.resolve(import.meta.dir, "../.."),
        env,
      })
      expect(result.exitCode).toBe(0)
      expect(await Bun.file(marker).exists()).toBe(mode === "eligible")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("configured module warms independently and only once, then finds a non-lexical match", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "silver-memory-warm-"))
  const module = path.join(dir, "local.mjs")
  const marker = path.join(dir, "loads")
  await Bun.write(
    module,
    `import {appendFileSync} from 'node:fs'; export const env={}; export const AutoTokenizer={async from_pretrained(){appendFileSync(${JSON.stringify(marker)}, 'one'); await Bun.sleep(140); return async input=>input;}}; export const AutoModel={async from_pretrained(){return async input=>({sentence_embedding:{tolist:()=>input.map(s=>s.includes('navegador')||s.includes('online')?[1,0]:[0,1])}});}};`,
  )
  const env = { ...process.env, SILVERCODE_MEMORY_TRANSFORMERS_MODULE: module, SILVERCODE_MEMORY_MODEL_DIR: dir }
  try {
    const code = `import { Store } from './src/memory/store'; import { search } from './src/memory/semantic'; const s=new Store(':memory:'); s.save('p',{category:'semantic',scope:'project',topic:'navegador',content:'Reaproveitar abas do navegador',source:{session:'s',message:'m',signal:'user'}}); const cold=await Promise.all(Array.from({length:3},()=>search(s,'p','pesquisas online'))); if(cold.some(rows=>rows.length)) throw Error('cold search did not stay lexical'); await Bun.sleep(300); if((await search(s,'p','pesquisas online'))[0]?.topic!=='navegador')throw Error('semantic result missing'); s.close();`
    const result = Bun.spawnSync([process.execPath, "-e", code], { cwd: path.resolve(import.meta.dir, "../.."), env })
    expect(new TextDecoder().decode(result.stderr)).toBe("")
    expect(result.exitCode).toBe(0)
    expect(await Bun.file(marker).text()).toBe("one")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startup timeout never launches model allocation after a slow tokenizer", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "silver-memory-slow-start-"))
  const module = path.join(dir, "slow.mjs")
  const events = path.join(dir, "stages")
  await Bun.write(
    module,
    `import {appendFileSync} from 'node:fs'; const record=stage=>appendFileSync(${JSON.stringify(events)},stage); export const env={}; export const AutoTokenizer={async from_pretrained(){record('tokenizer');await Bun.sleep(5_150);return async input=>input}}; export const AutoModel={async from_pretrained(){record('model');return async ()=>({})}};`,
  )
  const env = { ...process.env, SILVERCODE_MEMORY_TRANSFORMERS_MODULE: module, SILVERCODE_MEMORY_MODEL_DIR: dir }
  try {
    const code = `import { Store } from './src/memory/store'; import { search } from './src/memory/semantic'; const s=new Store(':memory:'); s.save('p',{category:'semantic',scope:'project',topic:'fixture',content:'fixture',source:{session:'s',message:'m',signal:'user'}}); for(const wait of [0,4900,350]) {await Bun.sleep(wait); if((await search(s,'p','fixture')).length!==1)throw Error('missing lexical result');} await Bun.sleep(250); s.close();`
    const result = Bun.spawnSync([process.execPath, "-e", code], { cwd: path.resolve(import.meta.dir, "../.."), env })
    expect(new TextDecoder().decode(result.stderr)).toBe("")
    expect(result.exitCode).toBe(0)
    expect(await Bun.file(events).text()).toBe("tokenizer")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test("recall drain reuses candidates, filters against the current view, and invalidates on either connection", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "silver-recall-drain-"))
  disposers.push(() => rmSync(dir, { recursive: true, force: true }))
  const filename = path.join(dir, "memory.db")
  const db = open(filename)
  const writer = open(filename)
  const drain = new RecallDrain()
  const root = { ...task(), root: "root-a" }
  const item = db.save("a", note("start"))
  let searches = 0
  const related = async (store: Store) => {
    searches++
    return store.search("a", "indentação")
  }
  expect((await drain.prepare(db, root, related))?.ids).toEqual([item.id])
  expect(await drain.prepare(db, { ...root, visible: item.content }, related)).toBeUndefined()
  expect(searches).toBe(1)
  db.save("a", note("start"))
  expect((await drain.prepare(db, root, related))?.ids).toEqual([item.id])
  expect(searches).toBe(1)
  db.update("a", item.id, "Use tab characters for indentação.", source("update"))
  expect((await drain.prepare(db, root, related))?.text).toContain("Use tab characters")
  expect(searches).toBe(2)
  writer.archive("a", item.id, source("external"))
  expect(await drain.prepare(db, root, related)).toBeUndefined()
  expect(searches).toBe(3)
  await drain.prepare(db, { ...root, root: "root-b" }, related)
  await drain.prepare(db, { ...root, root: "root-b", task: "a new question" }, related)
  expect(searches).toBe(5)
})

test("recall drain drops stale hybrid candidates after changes during await or candidate reads", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "silver-recall-drain-race-"))
  disposers.push(() => rmSync(dir, { recursive: true, force: true }))
  const filename = path.join(dir, "memory.db")
  const db = open(filename)
  const writer = open(filename)
  const drain = new RecallDrain()
  const input = { ...task("a", "new", "Revise indentação"), root: "root-race" }
  const old = db.save("a", note("old", { content: "Use espaços para indentação antiga." }))
  let calls = 0
  let finish!: (records: ReturnType<Store["search"]>) => void
  const pending = new Promise<ReturnType<Store["search"]>>((resolve) => {
    finish = resolve
  })
  const prepared = drain.prepare(db, input, async () => {
    calls++
    return pending
  })

  writer.archive("a", old.id, source("archive old"))
  const successor = writer.save(
    "a",
    note("successor", {
      topic: "indentação successor",
      content: "Use tabs para indentação no sucessor.",
    }),
  )
  finish([old])

  const memory = await prepared
  expect(memory?.ids).toEqual([successor.id])
  expect(memory?.text).toContain("Use tabs para indentação no sucessor.")
  expect(memory?.text).not.toContain("Use espaços para indentação antiga.")
  expect(calls).toBe(1)

  const stableOld = db.save("a", note("stable old", { content: "Use espaços para indentação durante leitura." }))
  const stableDrain = new RecallDrain()
  const readBaseline = db.baseline.bind(db)
  db.baseline = () => {
    const records = readBaseline()
    writer.archive("a", stableOld.id, source("archive during baseline read"))
    return records
  }
  let stableCalls = 0
  const stableMemory = await stableDrain.prepare(db, { ...input, root: "root-baseline-race" }, async (store, target) => {
    stableCalls++
    return store.search(target.project, target.task, { confirmed: true, excludeSession: target.session })
  })
  expect(stableMemory).toBeUndefined()
  expect(stableCalls).toBe(1)
})

test("usage writes only newly included IDs and retries a failed write", () => {
  const drain = new RecallDrain()
  const store = open()
  const calls: string[][] = []
  store.markUsed = (_project, _turn, ids) => {
    calls.push([...ids])
    if (calls.length === 1) throw new Error("busy")
  }
  expect(() => drain.markUsed(store, "a", "turn", ["x"])).toThrow("busy")
  drain.markUsed(store, "a", "turn", ["x"])
  drain.markUsed(store, "a", "turn", ["x"])
  drain.markUsed(store, "a", "turn", ["x", "y", "y"])
  drain.markUsed(store, "a", "next", ["x", "y"])
  expect(calls).toEqual([["x"], ["x"], ["y"], ["x", "y"]])
})

test("ambiguous negatives preserve user provenance without becoming automatic context", () => {
  const store = open()
  const stopped = feedback({ text: "Don't use this repo for tests.", source: source("ambiguous") })!
  const item = store.save("a", stopped)
  expect(item.status).toBe("observed")
  expect(item.authority).toBe(1)
  expect(store.read("a", item.id)?.revisions[0].signal).toBe("user")
  expect(recall(store, task("a", "new", "Run repo tests"))).toBeUndefined()
  const permanent = feedback({ text: "Never use this repo for smoke tests.", source: source("confirmed") })!
  expect(store.save("a", permanent).status).toBe("confirmed")
  const temporary = feedback({ text: "Não, neste projeto use espaços para indentação hoje.", source: source("today") })!
  expect(store.save("a", temporary).status).toBe("observed")
  expect(temporary.source.signal).toBe("user")
})

const projectFeedbackCases = [
  ["no use this project for smoke tests.", "episodic", "observed"],
  ["No need to use this project for smoke tests.", "episodic", "observed"],
  ["No one should use this project for smoke tests.", "episodic", "observed"],
  ["No one should use this project for smoke-tests.", "episodic", "observed"],
  ["don't use this project for smoke tests.", "episodic", "observed"],
  ["use this project for smoke tests.", "preference", "confirmed"],
  ["No, use this project for smoke tests.", "preference", "confirmed"],
  ["No preference on the runner, use this project for smoke tests.", "preference", "confirmed"],
  ["No exceptions: always use this project for smoke tests.", "preference", "confirmed"],
  ["No problem, use this project for smoke tests.", "preference", "confirmed"],
  ["No problem; use this project for smoke tests.", "preference", "confirmed"],
  ["No problem - use this project for smoke tests.", "preference", "confirmed"],
  ["No problem - for this project use the old runner.", "preference", "confirmed"],
  ["No matter which runner you use - always use this project for smoke tests.", "preference", "confirmed"],
  ["No problem\u2014use this project for smoke tests.", "preference", "confirmed"],
  ["No matter which runner you use, always use this project for smoke tests.", "preference", "confirmed"],
  ["No início de cada sessão neste projeto sempre reutilize as abas abertas.", "preference", "confirmed"],
  // Baseline behavior intentionally retained for spaced ASCII hyphens, even for ambiguous negatives.
  ["No one should use this project for smoke tests - even maintainers.", "preference", "confirmed"],
  ["No need to use this project for smoke tests - CI already runs them.", "preference", "confirmed"],
  ["No one should use this project for smoke tests - keep the old setup.", "preference", "confirmed"],
  ["No one should - ever - use this project for smoke tests.", "preference", "confirmed"],
  ["No need to run anything - CI will use this project for smoke tests.", "preference", "confirmed"],
  ["No one ought to - use this project for smoke tests.", "preference", "confirmed"],
  ["No matter which runner you can use - always use this project for smoke tests.", "preference", "confirmed"],
] as const

test.each(projectFeedbackCases)("classifies project feedback %j as %s and %s", (text, category, status) => {
  const store = open()
  const note = feedback({ text, source: source("smoke-test-feedback") })!
  expect(note.content).toBe(text)
  expect(note.category).toBe(category)
  const saved = store.save("a", note)
  expect(saved.status).toBe(status)
})

test.each(projectFeedbackCases.filter(([, , status]) => status === "observed").map(([text]) => text))(
  "keeps observed project feedback %j out of passive recall",
  (text) => {
    const store = open()
    store.save("a", feedback({ text, source: source("smoke-test-feedback") })!)
    expect(recall(store, task("a", "new", "Run smoke tests in this project"))).toBeUndefined()
  },
)

test.each(projectFeedbackCases.filter(([, , status]) => status === "confirmed").map(([text]) => text))(
  "includes confirmed project feedback %j verbatim in passive recall",
  (text) => {
    const store = open()
    store.save("a", feedback({ text, source: source("smoke-test-feedback") })!)
    expect(recall(store, task("a", "new", "Run smoke tests in this project"))).toContain(text)
  },
)
