// Wording for a memory write the store refused. It lives outside the tool so callers and
// tests can render it without loading the tool runtime.
export function unapplied(record: { status: string; content: string } | undefined) {
  if (!record) return "Not saved: this memory no longer exists. Do not tell the user it was saved."
  const reason =
    record.status === "confirmed" || record.status === "reinforced"
      ? "A model observation cannot override a confirmed user memory; ask the user to confirm the new value in their own words."
      : `This memory is ${record.status} rather than confirmed user knowledge, so a model write cannot replace it; ask the user to confirm the new value in their own words.`
  return [
    `Not applied: the stored memory was left unchanged (${record.status}) and still reads "${record.content}".`,
    "Your proposal is kept only as an unapplied revision, so do not report it as saved or corrected.",
    reason,
  ].join(" ")
}

export type Rendered = Record<string, unknown> & { notice?: string }

export function render(result: Rendered | null | undefined) {
  const body = JSON.stringify(result ?? null)
  return result?.notice ? `${result.notice}\n${body}` : body
}
