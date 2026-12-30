import { expect, test } from "bun:test"
import path from "node:path"
import { homeFirst, samePath, workspaceLabel } from "../src/util/session-workspace"

const home = path.resolve("/home/ana")

test("the user folder itself renders as Home", () => {
  expect(workspaceLabel(home, { home })).toBe("Home")
  expect(workspaceLabel(home + path.sep, { home })).toBe("Home")
})

test("a folder inside the user folder renders as Home plus its path, never a tilde", () => {
  const label = workspaceLabel(path.join(home, "projects", "silvercode"), { home })
  expect(label).toBe(["Home", "projects", "silvercode"].join(path.sep))
  expect(label).not.toContain("~")
})

test("a folder outside the user folder stays absolute", () => {
  const outside = path.resolve("/srv/work/api")
  expect(workspaceLabel(outside, { home })).toBe(outside)
})

test("a long workspace path keeps its tail so the workspace stays identifiable", () => {
  const label = workspaceLabel(path.join(home, "projects", "a-very-long-workspace-name"), { home, max: 16 })
  expect(label.length).toBeLessThanOrEqual(16)
  expect(label.startsWith("…")).toBe(true)
  expect(label.endsWith("workspace-name")).toBe(true)
})

test("same path compares resolved directories", () => {
  expect(samePath(home, home + path.sep)).toBe(true)
  expect(samePath(home, path.join(home, "other"))).toBe(false)
  expect(samePath(undefined, home)).toBe(false)
})

test("sessions from the user folder sort ahead while each side keeps recency order", () => {
  const rows = [
    { id: "a", directory: path.join(home, "projects", "x") },
    { id: "b", directory: home },
    { id: "c", directory: path.resolve("/srv/elsewhere") },
    { id: "d", directory: home },
  ]
  expect(homeFirst(rows, home).map((row) => row.id)).toEqual(["b", "d", "a", "c"])
})
