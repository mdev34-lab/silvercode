import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { and, eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionTitle } from "@opencode-ai/core/util/session-title"
import { testEffect } from "./lib/effect"

const projectDir = "/tmp/silvercode-session-title-test"

const projects = Layer.succeed(
  ProjectV2.Service,
  ProjectV2.Service.of({
    resolve: (directory) => Effect.succeed({ id: ProjectV2.ID.global, directory }),
    directories: () => Effect.succeed([]),
    commit: () => Effect.void,
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [ProjectV2.node, projects],
      [SessionExecution.node, SessionExecution.noopLayer],
    ],
  ),
)
const location = Location.Ref.make({ directory: AbsolutePath.make(projectDir) })

const millis = (created: SessionV2.Info) => DateTime.toEpochMillis(created.time.created)
const shape = (time: number, timeStyle: "short" | "medium") =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle }).format(time)

const seeded = (input: { id: string; title: string; created: number }) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make(projectDir), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: SessionV2.ID.make(input.id),
        project_id: ProjectV2.ID.global,
        slug: input.id,
        directory: AbsolutePath.make(projectDir),
        title: input.title,
        version: "test",
        time_created: input.created,
        time_updated: input.created,
      })
      .run()
      .pipe(Effect.orDie)
  })

describe("SessionV2.create fallback title", () => {
  it.effect("names an unnamed session with a friendly localized time", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })

      expect(created.title).toBe(`New session - ${shape(millis(created), "short")}`)
      expect(created.title).not.toContain("T")
      expect(created.title).not.toContain("Z")
      expect(created.title).not.toMatch(/\.\d{3}/)
    }),
  )

  it.effect("adds seconds once another session holds the same minute title", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const first = yield* session.create({ location })
      const second = yield* session.create({ location })

      expect(first.title).not.toBe(second.title)
      expect(second.title).toBe(`New session - ${shape(millis(second), "medium")}`)
      expect(SessionTitle.isDefault(second.title)).toBeTrue()
      expect(second.title).not.toMatch(/\.\d{3}/)
    }),
  )

  it.effect("ignores manually named sessions when checking for a collision", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const now = Date.now()
      yield* seeded({ id: SessionV2.ID.make("ses_seeded_named"), title: "Release checklist", created: now })

      const created = yield* session.create({ location })

      expect(created.title).toBe(`New session - ${shape(millis(created), "short")}`)
      expect(SessionTitle.isDefault("Release checklist")).toBeFalse()
    }),
  )

  it.effect("adds seconds when a nearby session still carries the minute title", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const now = Date.now()
      yield* seeded({
        id: SessionV2.ID.make("ses_seeded_title"),
        title: SessionTitle.fallback({ time: now }),
        created: now,
      })

      const created = yield* session.create({ location })

      expect(created.title).toBe(`New session - ${shape(millis(created), "medium")}`)
    }),
  )

  it.effect("does not rewrite titles of sessions that already exist", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const id = SessionV2.ID.make("ses_existing_fallback")
      yield* seeded({ id, title: "New session - 2026-06-06T12:34:56.789Z", created: Date.UTC(2026, 5, 6) })

      expect(yield* session.create({ id, location })).toMatchObject({ title: "New session - 2026-06-06T12:34:56.789Z" })
      expect(SessionTitle.isDefault("New session - 2026-06-06T12:34:56.789Z")).toBeTrue()
    }),
  )

  it.effect("never stores the raw ISO timestamp", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      const created = yield* session.create({ location })
      const row = yield* db
        .select()
        .from(SessionTable)
        .where(and(eq(SessionTable.id, created.id), eq(SessionTable.title, created.title)))
        .get()
        .pipe(Effect.orDie)

      expect(row?.title).toBe(created.title)
      expect(row?.title).not.toMatch(/^\d{4}-\d{2}-\d{2}T/)
    }),
  )
})
