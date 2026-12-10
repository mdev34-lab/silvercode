export * as SessionTitle from "./session-title"

const parentPrefix = "New session - "
const childPrefix = "Child session - "
const prefixes = [parentPrefix, childPrefix]

// Titles written before the friendly format shipped kept the raw ISO timestamp.
const legacy = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
// Every localized "medium date + short time" title names a four digit year and
// a clock time, e.g. "Dec 9, 2026, 8:22 PM", "9 de dez. de 2026, 20:22",
// "2026年12月9日 20:22", "9 Δεκ 2026, 8:22 μ.μ." and "9. dec. 2026, 20.22".
// Matching the exact shape would need the locale and timezone the title was
// written in, so those two markers recognize the format across locales while
// manual titles such as "New session - notes" stay user named.
const year = /[\p{Nd}]{4}/u
const clock = /[\p{Nd}]{1,2}[:.][\p{Nd}]{2}/u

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
  return legacy.test(suffix) || (year.test(suffix) && clock.test(suffix))
}
