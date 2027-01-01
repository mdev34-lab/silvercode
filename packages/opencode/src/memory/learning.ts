import { compact, words, type Note, type Source } from "./store"

// Short, explicitly phrased corrections can become current knowledge. Ambiguous feedback
// is recorded as an observation only, never a baseline instruction or a verified result.
export function feedback(input: {
  text: string
  source: Omit<Source, "signal">
  work?: { request: string; tools: string[]; tests?: "passed" | "failed"; artifact?: string }
}): Note | undefined {
  const text = compact(input.text, 420)
  if (!text) return undefined
  const phrase = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  if (/^(?:lgtm|jackpot|ficou (?:otimo|perfeito)|this (?:looks|works) (?:great|perfectly))[!. ]*$/u.test(phrase)) {
    const work = input.work && compact(input.work.request, 180)
    if (!work) return undefined
    const approach = input.work?.tools.slice(0, 4).join(", ") || "no recorded tools"
    const checks = input.work?.tests ? `; observed test outcome: ${input.work.tests}` : ""
    const artifact = input.work?.artifact ? ` Recorded artifact: ${input.work.artifact}.` : ""
    return {
      scope: "project",
      category: "episodic",
      topic: `approved ${words(work).slice(0, 8).join(" ")}`,
      content: `User approved work on: ${work}. Recorded tools: ${approach}${checks}.${artifact}`,
      source: { ...input.source, signal: "approval" },
    }
  }
  // Do not interpret examples, quotations, questions, source code, or a bare objection as standing instructions.
  if (/[?`"“”]/u.test(text) || /^(?:example|exemplo|imagine|suppose|if|se)\b/u.test(phrase)) return undefined
  const declared =
    /^(?:i prefer|eu prefiro|prefiro|always|sempre|never|nunca|from now on|de agora em diante|a partir de agora|for (?:this|the) (?:project|repo)|neste (?:projeto|repo)|neste repositorio)\b/u.test(
      phrase,
    )
  const correction =
    /^(?:no[,.]|nao[,.]|correcao\s*:|correction\s*:|corrig\w*\b|retific\w*\b|o correto\b|actually\b|na verdade\b|em vez d[eo]\b|instead of\b)/u.test(phrase)
  const imperative =
    /\b(?:use|reuse|keep|avoid|do not|don['’]t|always|never|prefer|reutilize|reaproveite|mantenha|evite|nao use|nao abra|prefiro|sempre|nunca)\b/u.exec(
      phrase,
    )
  const project =
    /\b(?:(?<english>(?:this|the current|our) (?:project|repo|repository|codebase))|nest[ea] (?:projeto|repo|repositorio|base de codigo)|nesse (?:projeto|repo|repositorio)|deste (?:projeto|repo|repositorio))\b/u.exec(
      phrase,
    )
  const temporary =
    /\b(?:just|only|for now|this time|today|(?:this|that|current) (?:file|task|turn|response|request|example|snippet)|so (?:desta vez|aqui|neste)|(?:nest[ea]|ness[ea]|dest[ea]) (?:arquivo|tarefa|resposta|vez|turno|trecho|exemplo)|por enquanto|hoje)\b/u.test(
      phrase,
    ) || /\b(?:in|for|no|na|em|para)\s+[^ ]+\.(?:[cm]?[jt]sx?|py|rs|go|json|ya?ml|md|css|html)\b/u.test(phrase)
  const personal =
    /\b(?:across (?:all|my) projects|in all (?:my )?projects|profile-wide|em todos os (?:meus )?projetos|para todos os (?:meus )?projetos)\b/u.test(
      phrase,
    ) && !project
  const durable =
    /\b(?:always|never|from now on|going forward|project-wide|sempre|nunca|de agora em diante|daqui pra frente|a partir de agora)\b/u.test(
      phrase,
    )
  // Only an explicit correction opener may confirm a declarative restatement, and only
  // when it also names the superseded value after a comma ("a indentação é de 2 espaços,
  // não de 4"). Weak openers ("actually", "na verdade", "em vez de") keep the older rule
  // that needs an imperative, so descriptive sentences about something that broke stay
  // unconfirmed.
  const explicit =
    /^(?:no[,.]|nao[,.]|correcao\s*:|correction\s*:|corrig(?:indo|e|o|ir)\b|corrijo\b|retific(?:ando|o)\b|o correto\b)/u.test(
      phrase,
    )
  // The contrast has to name the value being replaced: the prepositional form after the
  // comma (", não de 4", ", não de dois espaços"), short and ending its clause. A bare
  // "não <verb>" ("…, não sei por quê") or a prohibition that follows the comma
  // (", não feche o arquivo") is not a contrast, so it cannot confirm a preference.
  const contrast = /\s*[,;]\s*n[aã]o\s+d[eoa]s?\s+[^,.;!?\s][^,.;!?]{0,40}(?=[.!?;]|$)/u
  const restated = explicit && contrast.test(phrase)
  // The contrast after the comma names the value being replaced rather than forbidding an
  // action, so it is dropped before the negation guard runs. A negation of the action
  // itself ("Corrigindo: neste projeto não use tabs") still counts.
  const negative = /\b(?:do not|don['’]t|avoid|never|nao|evite|nunca)\b/u.test(
    (restated ? phrase.replace(contrast, "") : phrase).replace(/^(?:no|nao)[,.]\s*/u, ""),
  )
  const explicitPolicy = durable || /^(?:i prefer|eu prefiro|prefiro)\b/u.test(phrase)
  // Keep bare "no" before an imperative ambiguous. For indirect forms, keep
    // existing handling of punctuated phrases; a spaced ASCII hyphen (" - ") is
    // excluded from ambiguous handling and stays confirmed.
  const indirectLeadingNo =
    project?.groups?.english && /^no [^,.;:!\u2013\u2014]+[.!]*$/u.test(phrase) && !phrase.includes(" - ")
  const ambiguousLeadingNo = imperative && (phrase.slice(0, imperative.index) === "no " || indirectLeadingNo)
  // An explicit correction carries the user's own authority and may state the new value
  // declaratively, so it needs a scope and the old value, but not an imperative verb.
  const corrective = restated && (project || personal || durable) && words(phrase).length >= 4
  const actionable =
    corrective || ((declared || correction || (project && imperative)) && imperative && words(phrase).length >= 4)
  if (
    actionable &&
    !temporary &&
    !ambiguousLeadingNo &&
    (project || personal || durable) &&
    (!negative || explicitPolicy)
  ) {
    return {
      scope: personal ? "user" : "project",
      category: "preference",
      topic: topic(phrase),
      content: text,
      source: { ...input.source, signal: "user" },
    }
  }
  if (
    !temporary &&
    !negative &&
    /^(?:this (?:project|repo)|o (?:projeto|repositorio)|neste (?:projeto|repositorio))\b.{0,60}\b(?:uses?|runs on|depende de|usa|roda com)\b/u.test(
      phrase,
    )
  ) {
    return {
      scope: "project",
      category: "semantic",
      topic: topic(phrase),
      content: text,
      source: { ...input.source, signal: "user" },
    }
  }
  const browserComplaint =
    /\b(?:too many tabs|opened (?:so many|many) tabs|muitas abas|abas demais)\b/u.test(phrase) &&
    /\b(?:you|opened|slow|browser|abriu|travou|navegador)\b/u.test(phrase)
  if (browserComplaint && input.work) {
    return {
      scope: "project",
      category: "episodic",
      topic: "browser tabs abas",
      content: "For related browser research, reuse existing tabs and group related searches before opening more tabs.",
      source: { ...input.source, signal: "feedback" },
    }
  }
  if ((correction || actionable) && words(phrase).length >= 4) {
    return {
      scope: "project",
      category: "episodic",
      topic: `feedback ${words(phrase).slice(0, 9).join(" ")}`,
      content: text,
      source: { ...input.source, signal: "user" },
      observed: true,
    }
  }
}

function topic(text: string) {
  // Canonical slots cover frequent corrective toggles; default to a purpose following
  // 'for/para' when present, otherwise match only the same normalized formulation.
  if (/\b(?:indentation|indenting|indentacao|indente|indent|tabs or spaces)\b/u.test(text))
    return "code indentation indentacao"
  if (/\b(?:browser tabs|muitas abas|abas existentes|opened tabs|novas abas)\b/u.test(text)) return "browser tabs abas"
  if (/\b(?:commit messages?|mensagens? (?:de|do) commit)\b/u.test(text)) return "commit message mensagem"
  if (
    /\b(?:unit tests?|testes unitarios)\b/u.test(text) &&
    /\b(?:jest|vitest|pytest|mocha|unittest|testing library|bun test)\b/u.test(text)
  )
    return "unit tests framework testes unitarios"
  const purpose = text.match(/\b(?:for|para)\s+([^.!;,]+)/u)?.[1]
  return words(purpose ?? text)
    .slice(0, 8)
    .join(" ")
}

export function technical(input: {
  source: Omit<Source, "signal">
  suite: string
  outcome: "passed" | "failed"
}): Note | undefined {
  const suite = compact(input.suite, 180)
  if (!suite) return undefined
  return {
    scope: "project",
    category: "episodic",
    topic: `test ${words(suite).slice(0, 10).join(" ")}`,
    content: `Test command ${suite} ${input.outcome}. This is a recorded tool outcome, not a claim that the entire task succeeded.`,
    source: { ...input.source, signal: "tool" },
  }
}
