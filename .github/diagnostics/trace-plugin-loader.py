from pathlib import Path

p = Path('packages/opencode/test/cli/tui/plugin-loader.test.ts')
source = p.read_text()
for title, tag in [
    ('does not retry permanent file plugin load errors', 'permanent'),
    ('does not retry file plugin load errors caused by missing modules', 'missing-import'),
]:
    start = source.index(f'test("{title}"')
    end = source.index('\n})', start)
    case = source[start:end]
    case = case.replace('  await using tmp', f'''  const since = performance.now()
  const mark = (phase: string) => console.error(`[win-loader] {tag} ${{phase}} ms=${{Math.round(performance.now() - since)}}`)
  let tick = since
  const sampler = setInterval(() => {{
    const now = performance.now()
    if (now - tick > 250) mark(`event-loop-gap:${{Math.round(now - tick)}}ms rss:${{Math.round(process.memoryUsage.rss() / 1048576)}}MiB`)
    tick = now
  }}, 100).unref()
  using finished = {{ [Symbol.dispose]: () => {{ clearInterval(sampler); mark("after-cleanup") }} }}
  mark("before-tmpdir")
  await using tmp''', 1)
    case = case.replace('    init: async (dir) => {', '    init: async (dir) => {\n      mark("fixture-realpath-ready")', 1)
    case = case.replace('      return { spec:', '      mark("fixture-written")\n      return { spec:', 1)
    case = case.replace('  let waited = false', '  mark("tmpdir-ready")\n  let waited = false', 1)
    case = case.replace('        calls.push(["start", retry])', '        mark("loader-attempt")\n        calls.push(["start", retry])', 1)
    case = case.replace('        calls.push(["error", retry, stage])', '        mark(`loader-error:${stage}`)\n        calls.push(["error", retry, stage])', 1)
    case = case.replace('\n  expect(', '\n  mark("loader-returned")\n  expect(', 1)
    source = source[:start] + case + '\n  mark("before-cleanup")' + source[end:]
p.write_text(source)

p = Path('packages/opencode/src/plugin/loader.ts')
source = p.read_text()
needle = '    let mod\n    try {\n      mod = await import(row.entry)\n    } catch (error) {\n      return { ok: false, error }\n    }'
assert source.count(needle) == 1
source = source.replace(needle, '''    const trace = /(?:binary-plugin|missing-dependency-plugin\.ts)$/.test(row.entry)
    const since = performance.now()
    if (trace) console.error("[win-loader] before-import")
    let mod
    try {
      mod = await import(row.entry)
    } catch (error) {
      return { ok: false, error }
    } finally {
      if (trace) console.error(`[win-loader] after-import ms=${Math.round(performance.now() - since)}`)
    }''')
p.write_text(source)
