import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionTitle } from "@opencode-ai/core/util/session-title"
import { Session as SessionNs } from "@/session/session"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { testEffect } from "../lib/effect"

// Same instance-scoped composition as test/session/session.test.ts: Session
// resolves through the instance's location services, so the test needs a real
// instance store instead of compiling the Session node on its own.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      SessionNs.node,
      EventV2Bridge.node,
      SessionProjector.node,
      CrossSpawnSpawner.node,
      InstanceStore.node,
    ]),
    [
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces: false })],
      [
        InstanceBootstrap.node,
        Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void })),
      ],
    ],
  ),
)

const shape = (time: number, timeStyle: "short" | "medium") =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle }).format(time)

describe("session fallback title", () => {
  it.instance("names an unnamed session with a friendly localized time", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const stored = yield* session.get(created.id)

      expect(stored.title).toBe(`New session - ${shape(stored.time.created, "short")}`)
      expect(stored.title).not.toContain("T")
      expect(stored.title).not.toContain("Z")
      expect(stored.title).not.toMatch(/\.\d{3}/)
      expect(SessionNs.isDefaultTitle(stored.title)).toBeTrue()
    }),
  )

  it.instance("keeps titles the caller assigned", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* Effect.acquireRelease(session.create({ title: "Release checklist" }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )

      expect(created.title).toBe("Release checklist")
      expect(SessionNs.isDefaultTitle(created.title)).toBeFalse()
    }),
  )

  it.instance("adds seconds once another session holds the same minute title", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const first = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const second = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )

      expect(first.title).not.toBe(second.title)
      expect(second.title).toBe(`New session - ${shape(second.time.created, "medium")}`)
      expect(SessionNs.isDefaultTitle(second.title)).toBeTrue()
    }),
  )

  it.instance("keeps the child prefix for subagent sessions", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const parent = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const child = yield* Effect.acquireRelease(session.create({ parentID: parent.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )

      expect(child.title).toStartWith("Child session - ")
      expect(SessionTitle.isDefault(child.title)).toBeTrue()
    }),
  )

  it.instance("keeps fallback titles independent across different parents", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const firstParent = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const secondParent = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const firstChild = yield* Effect.acquireRelease(session.create({ parentID: firstParent.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const secondChild = yield* Effect.acquireRelease(session.create({ parentID: secondParent.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )

      expect(firstChild.title).toBe(`Child session - ${shape(firstChild.time.created, "short")}`)
      expect(secondChild.title).toBe(`Child session - ${shape(secondChild.time.created, "short")}`)
    }),
  )

  it.instance("adds seconds when sibling sessions share a fallback title", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const parent = yield* Effect.acquireRelease(session.create({}), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const firstChild = yield* Effect.acquireRelease(session.create({ parentID: parent.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const secondChild = yield* Effect.acquireRelease(session.create({ parentID: parent.id }), (info) =>
        session.remove(info.id).pipe(Effect.ignore),
      )
      const sameMinute = shape(firstChild.time.created, "short") === shape(secondChild.time.created, "short")

      expect(firstChild.title).toBe(`Child session - ${shape(firstChild.time.created, "short")}`)
      expect(secondChild.title).toBe(
        `Child session - ${shape(secondChild.time.created, sameMinute ? "medium" : "short")}`,
      )
    }),
  )
})
