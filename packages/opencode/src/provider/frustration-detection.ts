// Clean-room implementation of the publicly described Claude Code local
// phrase/keyword layers. No analytics transport and no background model calls.
const groups = [
  [
    "en-emphasis",
    /\b(?:wtf|wth|ffs|omfg|shit(?:ty|tiest)?|dumbass|horrible|awful|piss(?:ed|ing)? off|piece of (?:shit|crap|junk)|what the (?:fuck|hell)|fuck(?:ing)? (?:broken|useless|terrible|awful|horrible)|fuck you|screw (?:this|you)|so frustrating|this sucks|damn it)\b/iu,
  ],
  [
    "en-correction",
    /\b(?:no[, ]+that(?:'s| is) wrong|not what i asked|why did you|try again|undo that|that(?:'s| is) not right|you misunderstood)\b/iu,
  ],
  [
    "pt-emphasis",
    /(?:^|[^\p{L}\p{N}])(?:porra|merda|caralho|que saco|puta que pariu|ridículo|horrível|péssimo|frustrante)(?![\p{L}\p{N}])/iu,
  ],
  [
    "pt-correction",
    /(?:^|[^\p{L}\p{N}])(?:não foi (?:isso|o que) (?:que )?(?:eu )?pedi|você entendeu errado|tu entendeu errado|isso está errado|isso tá errado|desfaz (?:isso|aquilo)|tenta (?:de novo|novamente)|por que (?:você|tu) (?:fez|mudou|apagou))(?![\p{L}\p{N}])/iu,
  ],
] as const

type Pattern = (typeof groups)[number][0]

// Prompts can quote data/diagnostics. Dropping these spans before matching
// prevents their contents being mistaken for the user's own feedback.
function prose(text: string) {
  return text
    .replace(/^[\t ]*(?:`{3,}|~{3,}).*\n[\s\S]*?(?:^[\t ]*(?:`{3,}|~{3,})[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`+[^`\n]*`+/g, " ")
    .replace(/^[\t ]*>[^\n]*$/gm, " ")
    .replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu, " ")
}

export const hasProse = (text: string) => /[\p{L}\p{N}]/u.test(prose(text))

const directed =
  /\b(?:your (?:last |previous )?(?:answer|response|output|changes?|code|patch)|you (?:got|did|changed|deleted|wrote|made|understood)|not what i asked|you misunderstood|no[, ]+that(?:'s| is) wrong|undo that)\b|(?:^|[^\p{L}\p{N}])(?:(?:sua|tua) (?:resposta|alteração|mudança)|(?:seu|teu) (?:código|patch)|(?:você|tu) (?:fez|mudou|apagou|entendeu)|não foi (?:isso|o que) (?:que )?(?:eu )?pedi|desfaz (?:isso|aquilo))(?![\p{L}\p{N}])/iu

/** A hint, not a diagnosis. Only a directed match may count against a model. */
export function detect(text: string): { patterns: Pattern[]; attributed: boolean } {
  const clauses = prose(text).split(/[\n.!?;]+/u)
  const patterns = new Set<Pattern>()
  let attributed = false
  for (const clause of clauses) {
    const matches = groups.filter(([, pattern]) => pattern.test(clause)).map(([id]) => id)
    for (const id of matches) patterns.add(id)
    if (matches.length > 0 && directed.test(clause)) attributed = true
  }
  return { patterns: [...patterns], attributed }
}

export * as FrustrationDetection from "./frustration-detection"
