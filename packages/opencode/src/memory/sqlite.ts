import type { Database as BunDatabase } from "bun:sqlite"
import type { DatabaseSync } from "node:sqlite"

const bun = process.versions.bun ? await import("bun:sqlite") : undefined
const node = bun ? undefined : await import("node:sqlite")
type Value = string | number | null

export function open(filename: string) {
  const db = bun ? new bun.Database(filename, { strict: true }) : new node!.DatabaseSync(filename)
  function query<T = unknown, P extends Value[] = Value[]>(sql: string) {
    if (bun) {
      const statement = (db as BunDatabase).query<T, Value[]>(sql)
      return {
        get: (...params: P) => statement.get(...params),
        all: (...params: P) => statement.all(...params),
        run: (...params: P) => statement.run(...params),
      }
    }
    const statement = (db as DatabaseSync).prepare(sql)
    return {
      get: (...params: P) => statement.get(...params) as T | undefined,
      all: (...params: P) => statement.all(...params) as T[],
      run: (...params: P) => statement.run(...params),
    }
  }
  return {
    query,
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    write<T>(fn: () => T) {
      db.exec("BEGIN IMMEDIATE")
      try {
        const result = fn()
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    },
  }
}
