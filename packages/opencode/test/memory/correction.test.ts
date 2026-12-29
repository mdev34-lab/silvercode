import { describe, expect, test } from "bun:test"
import { Store, type Source } from "../../src/memory/store"
import { feedback } from "../../src/memory/learning"
import { render, unapplied } from "../../src/memory/notice"
import { mutation } from "../../src/tool/memory"

function open() {
  return new Store(":memory:")
}

const source = (message: string, signal: Source["signal"] = "user"): Source => ({
  session: "original",
  message,
  signal,
})

// A user may restate a project value in their own words ("a indentação é de 2 espaços,
// não de 4") instead of giving an imperative. Only an explicit correction opener plus a
// scope and the superseded value after a comma may confirm that; everything else keeps
// the older, stricter classification.
const cases = [
  [
    "Corrigindo o que eu disse antes: neste projeto a indentação é de 2 espaços, não de 4. A etiqueta agora é Corvo-913.",
    "preference",
    "confirmed",
  ],
  ["Corrigindo: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Corrige: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Corrijo: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Corrigir: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Correção: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Retificando: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["Retifico: neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  ["O correto neste projeto é a indentação de 2 espaços, não de 4.", "preference", "confirmed"],
  ["No, neste projeto a indentação é de 2 espaços, não de 4.", "preference", "confirmed"],
  // Only the prepositional contrast names the old value; a bare "não quatro" no longer confirms.
  ["Corrigindo: neste projeto use dois espaços para indentação, não quatro.", "episodic", "observed"],
  // Weak openers keep needing an imperative.
  ["Na verdade, neste projeto a indentação é de 2 espaços.", "episodic", "observed"],
  ["Na verdade, neste projeto a indentação é de 2 espaços, não de 4.", "episodic", "observed"],
  ["Actually, this project uses 2 spaces for indentation, not 4.", "episodic", "observed"],
  ["Em vez de 4 espaços, neste projeto a indentação é de 2.", "episodic", "observed"],
  // A descriptive sentence about something that broke is not a correction.
  ["Na verdade, neste projeto o cache quebrou depois do deploy.", "episodic", "observed"],
  ["Actually, the build broke after the upgrade in this project.", "episodic", "observed"],
  ["Corrigindo o bug do parser.", "episodic", "observed"],
  ["Corrigindo: este teste falhou, veja o log.", "episodic", "observed"],
  // The old value must be named after a comma, and the sentence must not be temporary.
  ["Corrigindo: neste projeto a indentação é de 2 espaços.", "episodic", "observed"],
  ["Corrigindo: neste projeto a indentação é de 2 espaços neste arquivo, não de 4.", "episodic", "observed"],
  ["Corrigindo: neste projeto a indentação é de 2 espaços, não de 4, por enquanto.", "episodic", "observed"],
  // Prohibitions stay unconfirmed.
  ["Corrigindo: neste projeto não use tabs.", "episodic", "observed"],
  ["Corrigindo: neste projeto não use tabs, use espaços.", "episodic", "observed"],
  ["Corrigindo: neste projeto evite tabs, não de 4.", "episodic", "observed"],
  ["Corrigindo: neste projeto a indentação é de 2 espaços, não sei por quê.", "episodic", "observed"],
  ["Corrigindo: neste projeto use 2 espaços, não feche o arquivo.", "episodic", "observed"],
  // #925 and #936 rows.
  ["No need to use this project for smoke tests.", "episodic", "observed"],
  ["no use this project for smoke tests.", "episodic", "observed"],
  ["No one should use this project for smoke tests.", "episodic", "observed"],
  ["Don't use this project for smoke tests.", "episodic", "observed"],
] as const

test.each(cases)("classifies correction %j as %s and %s", (text, category, status) => {
  const store = open()
  const note = feedback({ text, source: source("correction") })!
  expect(note.content).toBe(text)
  expect(note.category).toBe(category)
  expect(store.save("a", note).status).toBe(status)
})

describe("a corrected preference", () => {
  const teach = "Não, neste projeto use espaços de largura quatro para indentação. A etiqueta é Luar-487."
  const correct =
    "Corrigindo o que eu disse antes: neste projeto a indentação é de 2 espaços, não de 4. A etiqueta agora é Corvo-913."

  test("replaces the confirmed value and keeps the superseded revision readable", () => {
    const store = open()
    const first = store.save("a", feedback({ text: teach, source: source("one") })!)
    expect(first.status).toBe("confirmed")
    expect(first.content).toContain("Luar-487")

    const second = store.save("a", feedback({ text: correct, source: source("two") })!)
    expect(second.id).toBe(first.id)
    expect(second.status).toBe("confirmed")
    expect(second.content).toBe(correct)

    const history = store.read("a", first.id)!.revisions
    expect(history).toHaveLength(2)
    const superseded = history.find((entry) => entry.content.includes("Luar-487"))!
    expect(superseded.signal).toBe("user")
    expect(superseded.status).toBe("confirmed")
    const current = history.find((entry) => entry.content === correct)!
    expect(current.applied).toBe(1)
  })

  test("is not recalled as the superseded value", () => {
    const store = open()
    store.save("a", feedback({ text: teach, source: source("one") })!)
    store.save("a", feedback({ text: correct, source: source("two") })!)
    const rows = store.search("a", "indentacao")
    expect(rows).toHaveLength(1)
    expect(rows[0].content).toBe(correct)
  })

  test("leaves a weak opener on the same memory unconfirmed", () => {
    const store = open()
    const first = store.save("a", feedback({ text: teach, source: source("one") })!)
    const weak = feedback({
      text: "Na verdade, neste projeto a indentação é de 2 espaços, não de 4.",
      source: source("two"),
    })!
    const saved = store.save("a", weak)
    expect(saved.status).toBe("observed")
    const record = store.read("a", first.id)!.record
    expect(record.status).toBe("confirmed")
    expect(record.content).toContain("Luar-487")
  })
})

describe("a model write", () => {
  const agent = (message: string): Source => ({ session: "agent", message, signal: "agent" })

  test("never becomes confirmed, even when it repeats", () => {
    const store = open()
    const note = {
      category: "preference" as const,
      scope: "project" as const,
      topic: "code indentation indentacao",
      content: "Neste projeto use dois espaços para indentação.",
    }
    const first = store.save("a", { ...note, source: agent("one") })
    expect(first.status).toBe("observed")
    const second = store.save("a", { ...note, source: agent("two") })
    expect(second.status).toBe("observed")
    expect(store.read("a", first.id)!.record.status).toBe("observed")
  })

  test("cannot override a confirmed user memory and says it was not applied", () => {
    const store = open()
    const confirmed = store.save(
      "a",
      feedback({
        text: "Não, neste projeto use espaços de largura quatro para indentação.",
        source: source("one"),
      })!,
    )
    expect(confirmed.status).toBe("confirmed")

    const record = store.update("a", confirmed.id, "Neste projeto use dois espaços para indentação.", agent("update"))
    expect(record.content).toContain("largura quatro")

    const read = store.read("a", confirmed.id)!
    const proposed = read.revisions.find((entry) => entry.content.includes("dois espaços"))!
    expect(proposed.applied).toBe(0)
    expect(proposed.signal).toBe("agent")
    expect(read.record.status).toBe("confirmed")

    const notice = unapplied(read.record)
    expect(notice).toStartWith("Not applied:")
    expect(notice).toContain("largura quatro")
    expect(notice).toContain("cannot override a confirmed user memory")

    const output = render({ record: read.record, applied: false, notice })
    expect(output.startsWith(notice)).toBe(true)
    expect(output).toContain('"applied":false')
  })

  test("stays quiet when the write was applied", () => {
    const store = open()
    const saved = store.save(
      "a",
      feedback({ text: "Não, neste projeto use dois espaços para indentação.", source: source("one") })!,
    )
    const output = render({ record: store.read("a", saved.id)!.record, applied: true })
    expect(output).not.toContain("Not applied")
    expect(JSON.parse(output).applied).toBe(true)
  })

  test("reports a missing memory instead of reading as saved", () => {
    expect(unapplied(undefined)).toStartWith("Not saved:")
  })

  test("the tool path keeps the notice while the write stays unapplied", () => {
    const store = open()
    const saved = store.save(
      "a",
      feedback({ text: "Não, neste projeto use dois espaços para indentação.", source: source("one") })!,
    )
    const agent = { session: "later", message: "m1", signal: "agent" as const, event: "m1:c1" }
    store.update("a", saved.id, "Neste projeto use quatro espaços para indentação.", agent)
    const refused = mutation(store, "a", saved, agent)
    expect(refused.applied).toBe(false)
    expect(refused.notice).toStartWith("Not applied:")
    expect(refused.record?.content).toContain("dois espaços")

    const user = { session: "later", message: "m2", signal: "user" as const, event: "m2:c1" }
    store.update("a", saved.id, "Neste projeto use quatro espaços para indentação.", user)
    const accepted = mutation(store, "a", saved, user)
    expect(accepted.applied).toBe(true)
    expect(accepted.notice).toBeUndefined()
  })

  test("a refused write against an obsolete memory does not claim a confirmed memory", () => {
    const store = open()
    const saved = store.save(
      "a",
      feedback({ text: "Não, neste projeto use dois espaços para indentação.", source: source("one") })!,
    )
    store.archive("a", saved.id, source("two"))
    const notice = unapplied(store.read("a", saved.id)!.record)
    expect(notice).toContain("obsolete")
    expect(notice).not.toContain("cannot override a confirmed user memory")
  })
})
