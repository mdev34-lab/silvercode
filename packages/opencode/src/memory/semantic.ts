import path from "path"
import { pathToFileURL } from "url"
import type { Record, Store } from "./store"

export type Embedder = (input: string[]) => Promise<number[][]>
type SearchOptions = { limit?: number; confirmed?: boolean; excludeSession?: string }

const cache = new WeakMap<Embedder, Map<string, number[]>>()
const health = new WeakMap<Promise<Embedder>, { running: boolean; disabled: boolean }>()

function similarity(a: number[], b: number[]) {
  if (a.length !== b.length || !a.length || a.length > 4096) return 0
  let dot = 0
  let aa = 0
  let bb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    aa += a[i] ** 2
    bb += b[i] ** 2
  }
  return dot && aa && bb ? dot / Math.sqrt(aa * bb) : 0
}

export async function search(
  store: Store,
  project: string,
  query: string,
  options: SearchOptions = {},
  provided?: Promise<Embedder>,
) {
  const lexical = store.search(project, query, options)
  if (!query.trim()) return lexical
  const embedding = provided ?? configured()
  if (!embedding) return lexical
  const state = health.get(embedding) ?? { running: false, disabled: false }
  if (state.running || state.disabled) return lexical
  health.set(embedding, state)
  state.running = true
  const limit = Math.max(1, Math.min(options.limit ?? 6, 20))
  // This is an opportunistic bounded index. No information is kept solely in it and
  // a model failure or timeout gives callers the unmodified textual ranking.
  try {
    return await beforeDeadline(
      semantic().finally(() => {
        state.running = false
      }),
      900,
    )
  } catch {
    state.disabled = true
    return store.search(project, query, options)
  }

  async function semantic() {
    const embed = await embedding!
    if (state.disabled) return lexical
    const index = cache.get(embed) ?? new Map<string, number[]>()
    cache.set(embed, index)
    const candidates = store.candidates(project, options.confirmed, options.excludeSession)
    if (!candidates.length) return lexical
    const key = (entry: Record) => `${entry.id}:${entry.content}`
    const missing = candidates.filter((entry) => !index.has(key(entry))).slice(0, 12)
    const [needle, ...vectors] = await embed([query.slice(0, 1024), ...missing.map((entry) => entry.content)])
    if (state.disabled) return lexical
    if (!Array.isArray(needle) || vectors.length !== missing.length || !vectors.every(Array.isArray)) {
      throw new Error("Invalid local memory embedding output")
    }
    for (const [i, entry] of missing.entries()) index.set(key(entry), vectors[i])
    while (index.size > 384) index.delete(index.keys().next().value!)
    const nearest = candidates
      .flatMap((entry) => {
        const candidate = index.get(key(entry))
        if (!candidate) return []
        const score = similarity(needle, candidate)
        return Number.isFinite(score) && score >= 0.5 ? [{ entry, score }] : []
      })
      .sort((a, b) => b.score - a.score)
    const scores = new Map<string, { entry: Record; score: number }>()
    function add(entry: Record, score: number) {
      scores.set(entry.id, { entry, score: (scores.get(entry.id)?.score ?? 0) + score })
    }
    lexical.forEach((entry, i) => add(entry, 1 / (10 + i)))
    nearest.forEach(({ entry }, i) => add(entry, 1 / (12 + i)))
    return [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .flatMap(({ entry }) => {
        // An archive, revision or purge may have raced asynchronous inference.
        const current = store.read(project, entry.id)?.record
        return current && current.status !== "obsolete" && current.content === entry.content ? [current] : []
      })
  }
}

function beforeDeadline<A>(result: Promise<A>, ms: number) {
  return new Promise<A>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Local memory embedding timed out")), ms)
    result.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

type ModelOptions = { local_files_only: true; dtype?: "q8" }
type Model = (tokens: unknown) => Promise<{ sentence_embedding?: { tolist: () => number[][] } }>
type Tokenizer = (input: string[], options: { padding: true; truncation: true }) => Promise<unknown>
type Transformers = {
  env: { allowRemoteModels: boolean; allowLocalModels: boolean; localModelPath: string }
  AutoTokenizer: { from_pretrained: (model: string, options: ModelOptions) => Promise<Tokenizer> }
  AutoModel: { from_pretrained: (model: string, options: ModelOptions) => Promise<Model> }
}
let engine: Promise<Embedder> | undefined
let started = false

function configured() {
  if (started) return engine
  const module = process.env.SILVERCODE_MEMORY_TRANSFORMERS_MODULE
  const model = process.env.SILVERCODE_MEMORY_MODEL_DIR
  if (!module || !model || !path.isAbsolute(module) || !path.isAbsolute(model)) return undefined
  // One lazy warm-up per process. First and intervening queries use lexical results
  // rather than spending the inference budget on loading the SDK and weights.
  started = true
  const startupBudget = 5_000
  const deadline = performance.now() + startupBudget
  let cancelled = false
  function check() {
    if (cancelled || performance.now() >= deadline) throw new Error("Local memory startup timed out")
  }
  void beforeDeadline(load(module, model), startupBudget).then(
    (embed) => {
      engine = Promise.resolve(embed)
    },
    () => {
      cancelled = true
    },
  )
  return undefined

  async function load(module: string, model: string): Promise<Embedder> {
    const sdk: Transformers = await import(pathToFileURL(module).href)
    check()
    sdk.env.allowRemoteModels = false
    sdk.env.allowLocalModels = true
    sdk.env.localModelPath = path.dirname(model)
    const id = path.basename(model)
    const tokenizer = await sdk.AutoTokenizer.from_pretrained(id, { local_files_only: true })
    check()
    const modelFn = await sdk.AutoModel.from_pretrained(id, { local_files_only: true, dtype: "q8" })
    check()
    return async (texts) => {
      const result = await modelFn(await tokenizer(texts, { padding: true, truncation: true }))
      if (!result.sentence_embedding) throw new Error("Expected an ONNX model that exposes sentence_embedding")
      return result.sentence_embedding.tolist()
    }
  }
}
