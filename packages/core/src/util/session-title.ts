export * as SessionTitle from "./session-title"

const parentPrefix = "New session - "
const childPrefix = "Child session - "
const prefixes = [parentPrefix, childPrefix]

// Titles written before the friendly format shipped kept the raw ISO timestamp.
const legacy = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
// Match the complete medium-date + clock shape without knowing the locale
// that wrote it. The date alternatives cover month-first, day-first, numeric,
// and year-first formats. Unicode spaces and format characters include NBSP,
// narrow NBSP, and the direction marks used by RTL locales.
const whitespace = String.raw`[\p{Zs}\p{Cf}]`
const date = [
  String.raw`[\p{L}\p{M}\p{P}]{2,6}${whitespace}+\p{Nd}{1,2},?${whitespace}+\p{Nd}{4}`,
  String.raw`\p{Nd}{1,2}\.?${whitespace}+(?:[\p{L}\p{M}\p{P}]{1,6}\.?${whitespace}+){1,4}\p{Nd}{4}`,
  String.raw`\p{Nd}{1,2}${whitespace}*[./-]${whitespace}*\p{Nd}{1,2}${whitespace}*[./-]${whitespace}*\p{Nd}{4}`,
  String.raw`\p{Nd}{4}${whitespace}*[./-]${whitespace}*\p{Nd}{1,2}${whitespace}*[./-]${whitespace}*\p{Nd}{1,2}`,
  String.raw`\p{Nd}{4}年\p{Nd}{1,2}月\p{Nd}{1,2}日`,
]
const clock = String.raw`\p{Nd}{1,2}[:.]\p{Nd}{2}(?:[:.]\p{Nd}{2})?`
const friendly = new RegExp(
  `^(?:${date.join("|")})\\.?[,،]?${whitespace}+(?:[\\p{L}\\p{M}.]+${whitespace}+)?${clock}(?:${whitespace}+[\\p{L}\\p{M}.]+)?$`,
  "u",
)

const minuteOptions = { dateStyle: "medium", timeStyle: "short" } as const
const secondOptions = { dateStyle: "medium", timeStyle: "medium" } as const
const formats = new Map<string, Intl.DateTimeFormat>()

function format(time: number, options: Intl.DateTimeFormatOptions) {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale
  const key = `${locale}:${options.timeStyle}`
  let dateFormat = formats.get(key)
  if (!dateFormat) {
    dateFormat = new Intl.DateTimeFormat(locale, options)
    formats.set(key, dateFormat)
  }
  return dateFormat.format(time)
}

/**
 * Friendly fallback title for a session nobody has named yet, e.g.
 * "New session - Dec 9, 2026, 8:22 PM" in en-US or
 * "New session - 9 de dez. de 2026, 20:22" in pt-BR.
 *
 * Minutes keep the title short. Because two sessions created inside the same
 * minute would read the same, `taken` switches to seconds once that title
 * already belongs to another session.
 */
export function fallback(input: { parentID?: string; time: number; taken?: boolean }) {
  const prefix = input.parentID ? childPrefix : parentPrefix
  return prefix + format(input.time, input.taken ? secondOptions : minuteOptions)
}

/** True while a session still carries an untouched generated fallback title. */
export function isDefault(title: string) {
  const prefix = prefixes.find((item) => title.startsWith(item))
  if (!prefix) return false
  const suffix = title.slice(prefix.length)
  return legacy.test(suffix) || friendly.test(suffix)
}
