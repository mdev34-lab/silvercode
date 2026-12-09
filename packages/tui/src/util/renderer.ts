import type { CliRenderer } from "@opentui/core"

function waitClosed(closed: Promise<void> | undefined) {
  if (!closed) return Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 5000)
  })
  return Promise.race([closed.catch(() => {}), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export function destroyRenderer(
  renderer: Pick<CliRenderer, "isDestroyed" | "setTerminalTitle" | "destroy" | "closed">,
): Promise<void> {
  // Since 0.6 the renderer rejects terminal writes as soon as its session starts closing,
  // so the title reset stays best effort while the destroy itself stays guarded.
  try {
    renderer.setTerminalTitle("")
  } catch {}
  if (renderer.isDestroyed) return waitClosed(renderer.closed)
  renderer.destroy()
  // destroy() only STARTS the async teardown (terminal restore, surface
  // flush): in 0.6.6 it settles on `closed`, and a caller about to exit the
  // process must await it or the terminal can be left unrestored.  When
  // destruction was already in flight (self-destroy / another caller), still
  // await `closed` so callers do not race native teardown.
  return waitClosed(renderer.closed)
}
