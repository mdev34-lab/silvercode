import { describe, expect, test } from "bun:test"
import { liftNestedMcp } from "../../src/config/normalize"

describe("config normalization: nested mcp servers", () => {
  test("a nested server is lifted into the flat map", () => {
    const lifted = liftNestedMcp({
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: { rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } } },
    }) as { mcp: Record<string, unknown> }
    expect(lifted.mcp).toEqual({ rokumcp: { type: "local", command: ["npx", "-y", "roku-mcp"] } })
    expect(lifted.mcp).not.toHaveProperty("servers")
  })

  test("a nested disabled flag becomes the flat enabled flag", () => {
    const lifted = liftNestedMcp({ mcp: { servers: { off: { type: "local", command: ["x"], disabled: true } } } }) as {
      mcp: Record<string, unknown>
    }
    expect(lifted.mcp.off).toEqual({ type: "local", command: ["x"], enabled: false })
  })

  test("a nested entry keeps its siblings", () => {
    const lifted = liftNestedMcp({
      mcp: { servers: { a: { type: "local", command: ["a"] }, b: { type: "remote", url: "https://x" } } },
    }) as { mcp: Record<string, unknown> }
    expect(lifted.mcp.a).toEqual({ type: "local", command: ["a"] })
    expect(lifted.mcp.b).toEqual({ type: "remote", url: "https://x" })
  })

  test("a numeric mcp.timeout is dropped, because v1 cannot decode one there", () => {
    const lifted = liftNestedMcp({
      mcp: { timeout: 5000, servers: { a: { type: "local", command: ["a"] } } },
    }) as { mcp: Record<string, unknown> }
    expect(lifted.mcp).not.toHaveProperty("timeout")
    expect(lifted.mcp.a).toEqual({ type: "local", command: ["a"] })
  })

  test("a nested server literally named timeout survives as a server", () => {
    const lifted = liftNestedMcp({
      mcp: { servers: { timeout: { type: "local", command: ["x"] } } },
    }) as { mcp: Record<string, unknown> }
    expect(lifted.mcp.timeout).toEqual({ type: "local", command: ["x"] })
  })

  test("a v2 object-form timeout is dropped instead of leaving the file unloadable", () => {
    const lifted = liftNestedMcp({
      mcp: { timeout: { request: 5000 }, servers: { a: { type: "local", command: ["a"] } } },
    }) as { mcp: Record<string, unknown> }
    expect(lifted.mcp).not.toHaveProperty("timeout")
    expect(lifted.mcp.a).toEqual({ type: "local", command: ["a"] })
  })

  test("a server literally named servers is not mistaken for the wrapper", () => {
    const flat = { mcp: { servers: { type: "local", command: ["x"] } } }
    expect(liftNestedMcp(flat)).toBe(flat)
  })

  test("a wrapper holding anything that is not a server entry is not lifted", () => {
    const mixed = { mcp: { servers: { a: { type: "local", command: ["a"] }, b: "nope" } } }
    expect(liftNestedMcp(mixed)).toBe(mixed)
    const disabledOnly = { mcp: { servers: { a: { command: ["a"] } } } }
    expect(liftNestedMcp(disabledOnly)).toBe(disabledOnly)
  })

  test("a flat config is untouched", () => {
    const flat = { mcp: { rokumcp: { type: "local", command: ["npx"] } } }
    expect(liftNestedMcp(flat)).toBe(flat)
  })

  test("configs without mcp, or with a non-object mcp, pass through", () => {
    expect(liftNestedMcp({ agent: {} })).toEqual({ agent: {} })
    const scalar = { mcp: "nope" }
    expect(liftNestedMcp(scalar)).toBe(scalar)
  })
})
