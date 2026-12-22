import { open } from "./sqlite"

export const categories = ["preference", "semantic", "episodic", "procedural"] as const
export const scopes = ["global", "user", "project"] as const
export type Category = (typeof categories)[number]
export type Scope = (typeof scopes)[number]
export type Status = "observed" | "confirmed" | "reinforced" | "obsolete"
export type Source = {
  session: string
  message: string
  signal: "user" | "feedback" | "approval" | "tool" | "agent"
  event?: string
}
export type Record = {
  id: string
  category: Category
  scope: Scope
  project: string
  topic: string
  content: string
  status: Status
  authority: number
  confidence: number
  evidence: number
  created_at: number
  updated_at: number
}
export type Note = {
  category: Category
  scope: Scope
  topic: string
  content: string
  source: Source
  observed?: true
}

type Revision = {
  event: string
  session: string
  message: string
  signal: Source["signal"]
  content: string
  changed_at: number
  status: Status
  applied: 0 | 1
}

const schema = `
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('preference','semantic','episodic','procedural')),
  scope TEXT NOT NULL CHECK (scope IN ('global','user','project')),
  project TEXT NOT NULL,
  topic TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('observed','confirmed','reinforced','obsolete')),
  authority INTEGER NOT NULL,
  confidence REAL NOT NULL,
  evidence INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((scope = 'project') = (project <> '')),
  UNIQUE(category, scope, project, topic)
);
CREATE INDEX IF NOT EXISTS memory_scope ON memory(project, status, category, updated_at DESC);
CREATE TABLE IF NOT EXISTS revision (
  memory_id TEXT NOT NULL REFERENCES memory(id),
  event TEXT NOT NULL,
  session TEXT NOT NULL,
  message TEXT NOT NULL,
  signal TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  applied INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, event)
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(topic, content, content='memory', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON memory BEGIN
  INSERT INTO memory_fts(rowid, topic, content) VALUES (new.rowid, new.topic, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memory_update AFTER UPDATE OF topic, content ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, topic, content) VALUES ('delete', old.rowid, old.topic, old.content);
  INSERT INTO memory_fts(rowid, topic, content) VALUES (new.rowid, new.topic, new.content);
END;
`

const visible = "(scope IN ('user', 'global') OR (scope = 'project' AND project = ?))"
const active = "status IN ('confirmed', 'reinforced')"

export function words(input: string) {
  return [
    ...new Set(
      input
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .match(/[\p{L}\p{N}_-]+/gu) ?? [],
    ),
  ]
}

// Prefer to skip oversized notes or apparent credentials rather than quietly preserving them elsewhere.
export function compact(input: string, max: number) {
  const text = input
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
  if (
    !text ||
    Buffer.byteLength(text) > max ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16})\b|\b(?:password|senha|token|secret|api[_ -]?key)\s*[:=]\s*\S{4,}|\bBearer\s+\S{8,}/iu.test(
      text,
    )
  )
    return undefined
  return text
}

function rank(signal: Source["signal"]) {
  return signal === "user" ? 3 : signal === "approval" || signal === "tool" || signal === "feedback" ? 2 : 1
}

export class Store {
  readonly #db: ReturnType<typeof open>
  #recallRevision = 0

  constructor(filename: string) {
    const db = open(filename)
    try {
      db.exec("PRAGMA busy_timeout = 500; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL")
      db.write(() => {
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version
        if (version === 3) return
        if (version !== 0 && version !== 1 && version !== 2)
          throw new Error("Unsupported Silvercode memory database version")
        if (version === 0) db.exec(schema)
        db.exec(`CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON memory BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, topic, content) VALUES ('delete', old.rowid, old.topic, old.content);
        END;
        CREATE TABLE IF NOT EXISTS memory_usage (
          memory_id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
          turn TEXT NOT NULL,
          PRIMARY KEY(memory_id, turn)
        ); PRAGMA user_version = 3`)
      })
    } catch (error) {
      db.close()
      throw error
    }
    this.#db = db
  }

  close() {
    this.#db.close()
  }

  recallVersion() {
    // SQLite data_version only tracks commits made by other connections.
    const external = this.#db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version
    return `${this.#recallRevision}:${external}`
  }

  #change<T>(fn: () => T) {
    const changes = this.#db.query<{ count: number }, []>("SELECT total_changes() AS count")
    const before = changes.get()?.count
    const result = this.#db.write(fn)
    if (changes.get()?.count !== before) this.#recallRevision++
    return result
  }

  read(project: string, id: string) {
    const record = this.#db
      .query<Record, [string, string]>(`SELECT * FROM memory WHERE id = ? AND ${visible}`)
      .get(id, project)
    if (!record) return undefined
    const revisions = this.#db
      .query<
        Revision,
        [string]
      >("SELECT event, session, message, signal, content, status, applied, changed_at FROM revision WHERE memory_id = ? ORDER BY rowid DESC LIMIT 25")
      .all(id)
    return { record, revisions }
  }

  search(
    project: string,
    query: string,
    options: { limit?: number; confirmed?: boolean; excludeSession?: string } = {},
  ) {
    const terms = words(query.slice(0, 2048))
      .filter((word) => word.length >= 2 && !stop.has(word))
      .slice(0, 20)
    if (!terms.length) return []
    const limit = Math.max(1, Math.min(options.limit ?? 6, 20))
    const match = terms.map((term) => `"${term}"`).join(" OR ")
    return this.#db
      .query<Record, [string, string, string, string, number]>(
        `
      SELECT m.* FROM memory_fts JOIN memory m ON m.rowid = memory_fts.rowid
      WHERE memory_fts MATCH ? AND ${visible} AND status <> 'obsolete'
        ${options.confirmed ? `AND ${active}` : ""}
        AND (? = '' OR EXISTS (SELECT 1 FROM revision r WHERE r.memory_id = m.id AND r.session <> ? AND r.content = m.content AND r.applied = 1))
      ORDER BY bm25(memory_fts, 2.0, 1.0), authority DESC, updated_at DESC, id LIMIT ?
    `,
      )
      .all(match, project, options.excludeSession ?? "", options.excludeSession ?? "", limit)
  }

  candidates(project: string, confirmed = false, excludeSession = "") {
    return this.#db
      .query<Record, [string, string, string]>(
        `
      SELECT m.* FROM memory m WHERE ${visible} AND status <> 'obsolete'
        ${confirmed ? `AND ${active}` : ""}
        AND (? = '' OR EXISTS (SELECT 1 FROM revision r WHERE r.memory_id = m.id AND r.session <> ? AND r.content = m.content AND r.applied = 1))
      ORDER BY authority DESC, updated_at DESC, id LIMIT 48
    `,
      )
      .all(project, excludeSession, excludeSession)
  }

  list(
    project: string,
    options: { query?: string; scope?: "all" | "project" | "profile"; recent?: boolean; page?: number } = {},
  ) {
    const terms = words((options.query ?? "").slice(0, 1024)).slice(0, 12)
    const query = terms.map((term) => `"${term}"*`).join(" AND ")
    if (options.query?.trim() && !query) return { entries: [], more: false }
    const bind = query ? [query, project] : [project]
    const scope =
      options.scope === "project"
        ? "AND scope = 'project'"
        : options.scope === "profile"
          ? "AND scope <> 'project'"
          : ""
    const order = options.recent ? "updated_at DESC, id" : "uses DESC, updated_at DESC, id"
    const page = Math.max(0, Math.min(Math.floor(options.page ?? 0), 100_000))
    const entries = this.#db
      .query<Record & { uses: number }>(
        `
      SELECT m.*, (SELECT count(*) FROM memory_usage u WHERE u.memory_id = m.id) AS uses
      FROM memory m ${query ? "JOIN memory_fts ON memory_fts.rowid = m.rowid AND memory_fts MATCH ?" : ""}
      WHERE ${visible} ${scope}
      ORDER BY ${order} LIMIT 61 OFFSET ?
    `,
      )
      .all(...bind, page * 60)
    return { entries: entries.slice(0, 60), more: entries.length > 60 }
  }

  markUsed(project: string, turn: string, ids: readonly string[]) {
    if (!ids.length) return
    this.#db.write(() => {
      const statement = this.#db.query(`INSERT OR IGNORE INTO memory_usage (memory_id, turn)
        SELECT id, ? FROM memory WHERE id = ? AND ${visible} AND ${active}`)
      for (const id of ids) statement.run(turn, id, project)
    })
  }

  baseline() {
    return this.#db
      .query<Record, []>(
        `
      SELECT * FROM memory WHERE project = '' AND ${active} AND category IN ('preference', 'procedural')
      ORDER BY authority DESC, updated_at DESC, id LIMIT 12
    `,
      )
      .all()
  }

  project(project: string) {
    return this.#db
      .query<Record, [string]>(
        `
      SELECT * FROM memory WHERE scope = 'project' AND project = ? AND ${active} AND category <> 'episodic'
      ORDER BY authority DESC, updated_at DESC, id LIMIT 10
    `,
      )
      .all(project)
  }

  save(project: string, note: Note) {
    const topic = compact(words(note.topic).slice(0, 12).join(" "), 120)
    const content = compact(note.content, 420)
    if (!topic || !content || (note.scope === "project" && !project))
      throw new Error("Invalid, sensitive, or oversized memory")
    const scopeProject = note.scope === "project" ? project : ""
    return this.#change(() => {
      const prior = this.#db
        .query<
          Record,
          [Category, Scope, string, string]
        >("SELECT * FROM memory WHERE category = ? AND scope = ? AND project = ? AND topic = ?")
        .get(note.category, note.scope, scopeProject, topic)
      return this.#write(prior, { ...note, content, topic }, scopeProject)
    })
  }

  update(project: string, id: string, content: string, source: Source) {
    const text = compact(content, 420)
    if (!text) throw new Error("Invalid, sensitive, or oversized memory")
    return this.#change(() => {
      const prior = this.read(project, id)?.record
      if (!prior) throw new Error("Memory not found")
      return this.#write(prior, { ...prior, content: text, source }, prior.project)
    })
  }

  archive(project: string, id: string, source: Source) {
    return this.#change(() => {
      const prior = this.read(project, id)?.record
      if (!prior) throw new Error("Memory not found")
      if (prior.status === "obsolete") return prior
      const time = Date.now()
      this.#revise({ ...prior, status: "obsolete" }, source, time, 1)
      this.#db.query("UPDATE memory SET status = 'obsolete', updated_at = ? WHERE id = ?").run(time, id)
      return { ...prior, status: "obsolete" as const, updated_at: time }
    })
  }

  purge(project: string, id: string) {
    return this.#change(() => {
      const prior = this.#db
        .query<Record, [string, string]>(`SELECT * FROM memory WHERE id = ? AND ${visible}`)
        .get(id, project)
      if (!prior) throw new Error("Memory not found")
      this.#db.query("DELETE FROM revision WHERE memory_id = ?").run(id)
      this.#db.query("DELETE FROM memory WHERE id = ?").run(id)
      return { id, purged: true }
    })
  }

  #revise(record: Record, source: Source, time: number, applied: 0 | 1) {
    this.#db
      .query(
        `
      INSERT INTO revision (memory_id, event, session, message, signal, content, status, applied, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        record.id,
        source.event ?? `${source.session}:${source.message}:${source.signal}`,
        source.session,
        source.message,
        source.signal,
        record.content,
        record.status,
        applied,
        time,
      )
  }

  #write(prior: Record | null | undefined, note: Note, project: string): Record {
    const event = note.source.event ?? `${note.source.session}:${note.source.message}:${note.source.signal}`
    if (prior && this.#db.query("SELECT 1 FROM revision WHERE memory_id = ? AND event = ?").get(prior.id, event))
      return prior
    const time = Date.now()
    const authority = note.observed ? 1 : rank(note.source.signal)
    const same = prior && prior.content.toLowerCase() === note.content.toLowerCase()
    const keep = prior && (prior.authority > authority || (prior.status === "obsolete" && authority < 3))
    if (prior && keep && (!same || note.observed || prior.status === "obsolete")) {
      this.#revise({ ...prior, content: note.content, status: "observed" }, note.source, time, 0)
      return prior
    }
    const count = same && prior?.status !== "obsolete" ? prior.evidence + 1 : 1
    const strongest = same ? Math.max(prior.authority, authority) : authority
    const status: Status = strongest < 2 ? "observed" : count > 1 ? "reinforced" : "confirmed"
    const result: Record = {
      id: prior?.id ?? crypto.randomUUID(),
      category: note.category,
      scope: note.scope,
      project,
      topic: note.topic,
      content: note.content,
      status,
      authority: strongest,
      confidence: strongest === 3 ? 1 : strongest === 2 ? 0.8 : 0.4,
      evidence: count,
      created_at: prior?.created_at ?? time,
      updated_at: time,
    }
    this.#db
      .query(
        `
      INSERT INTO memory VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET content = excluded.content, status = excluded.status,
        authority = excluded.authority, confidence = excluded.confidence,
        evidence = excluded.evidence, updated_at = excluded.updated_at
    `,
      )
      .run(
        result.id,
        note.category,
        note.scope,
        project,
        note.topic,
        note.content,
        status,
        strongest,
        result.confidence,
        count,
        result.created_at,
        time,
      )
    this.#revise(result, note.source, time, 1)
    return result
  }
}

const stop = new Set([
  "the",
  "for",
  "and",
  "not",
  "are",
  "can",
  "that",
  "this",
  "with",
  "about",
  "please",
  "from",
  "use",
  "using",
  "what",
  "when",
  "uma",
  "para",
  "que",
  "com",
  "sem",
  "das",
  "dos",
  "por",
  "isso",
  "qual",
  "como",
  "meu",
  "minha",
  "meus",
  "pode",
  "usar",
])
