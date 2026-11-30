# Diagnosis: TUI crashes after sending a message with no terminal output

Branch `arena/0f857a0f-silvercode` @ `92994c7` (merge of #879, the recent UI work).

Two questions were asked: **(a)** what crash is triggered by sending a message, and
**(b)** why no error/output is ever shown. Part (b) is fully root-caused below with code
references. Part (b) also explains why (a) is invisible; the crash trigger itself could
not be reproduced in this environment (details + capture recipe below).

---

## Part (b): why nothing is printed — root cause

The TUI can exit with **zero output and exit code 0** through several concrete,
code-verified defects. Together they convert any failure that bypasses the hooked error
events into a silent quit.

### B1. The app only ever prints an error if `exit.reason` was set — otherwise `exit(0)`

- `packages/tui/src/app.tsx:402-404` is the **only** place a TUI failure is written to
  the terminal after shutdown:

  ```ts
  if (result.reason !== undefined)
    process.stderr.write((cliErrorMessage(result.reason) ?? errorFormat(result.reason)) + "\n")
  if (result.consoleLogs) process.stderr.write("Renderer console cache:\n" + result.consoleLogs + "\n")
  ```

- `packages/tui/src/app.tsx:277` — any renderer `destroy` event resolves the shutdown
  deferred with `Effect.void`, leaving `exit.reason === undefined` unless `stopOnError`
  or `ExitProvider exit(reason)` ran first.
- `packages/opencode/src/cli/cmd/tui.ts:360` — the handler ends with an unconditional
  `process.exit(0)`.

**Result:** renderer destroyed without a reason ⇒ terminal restored cleanly, shell
prompt returns, **no message, exit code 0** — exactly the reported symptom.

### B2. opentui's `handleError` funnel is invisible, and its native-session path self-destroys the renderer

This is the primary mechanism:

1. The renderer is created with `openConsoleOnError: false` (`app.tsx:210`). That
   disables opentui's own error overlay — the one component that would *display* the
   error (#374 fixed the related symptoms by adding `stopOnError`, see below).
2. From renderer construction, opentui activates console capture: `consoleMode` setter →
   `terminalConsoleCache.activate()` → `overrideConsoleMethods()` — every
   `console.error/warn/log` call is redirected into an **in-memory cache only**
   (`@opentui/core` `chunk-bun-6qjat6qa.js`, chars ~637019 and ~769809).
3. `handleError` (char ~751193) is simply:

   ```js
   handleError = (error) => {
     console.error(error);            // → cache only (overlay disabled) → invisible
     if (this._openConsoleOnError && ...) this.console.show();
   }
   ```

4. Silvercode hooks `render:error`, `handler:error`, `uncaughtException`,
   `unhandledRejection` (`app.tsx:252-262`) — but **never `handleError`**.
5. opentui's native-session failure path then does (char ~762467):

   ```js
   this.nativeSession.closed.catch((error) => {
     if (this._isDestroyed) return;
     try { ... this.handleError(error); }   // real error → invisible cache
     catch {} finally { this.destroy(); }   // renderer destroys ITSELF
   });
   ```

6. The app sees only `destroy` → B1 → **silent `exit(0)`**, and the actual error text
   stays in the console cache because `exit.consoleLogs` is captured **only inside
   `stopOnError`** (`app.tsx:248`) — this path never sets it, so it is never dumped.

Other `handleError` call sites (native resize/mode/transition failures — chars ~812881,
~818084, ~837128, ~837383, ~768018, ~869206) fail *silently too* but leave the app
running (frozen/incorrect UI rather than an exit).

### B3. The empty-string error-message trap

`packages/tui/src/util/error.ts`:

- line 70: `UICancelledError` → returns `""` (empty string, explicitly)
- lines 13/16/48: `CliError` / `AccountServiceError` / `ConfigFrontmatterError` with a
  missing message field → `?? ""`

`app.tsx:403` uses `cliErrorMessage(...) ?? errorFormat(...)` — `??` only falls through
on `null`/`undefined`, so `""` wins and stderr receives just `"\n"`. Effectively silent.
(`UICancelledError` itself is currently thrown only by CLI commands, so this is a latent
trap rather than the live trigger — but any tagged error with an empty message hits it.)

### B4. Worker-crash diagnostics are written where they cannot be seen

- **Restart logs**: `packages/opencode/src/cli/tui/worker-process.ts:125` —
  `const log = options.log ?? console.error`. This snapshots the *original*
  `console.error` at worker-creation time (the worker is created before the renderer
  overrides console methods), and `cli/cmd/tui.ts` passes no `log` callback. The message
  ("`[silvercode] Bun worker crashed (signal …); restarting (n/3)...`") goes to raw
  stderr — i.e. **into the active alternate screen**, where subsequent repaints garble it
  and the eventual screen restore discards it. (Verified in a PTY capture: the bytes
  reach the tty but live inside the alt-screen stream.)
- **Permanent-death notice**: `cli/cmd/tui.ts:251-254` —
  `UI.error("Bun worker stopped unexpectedly (…)")` likewise writes to stderr while the
  alternate screen is active, then only sets `process.exitCode = 1`; the TUI keeps
  running, and the trailing `process.exit(0)` later **overrides the exit code to 0**.
- Any other `console.error` from TUI code after renderer init is cache-only (B2).

### Summary of the reporting gaps

| Failure class | Hooked? | What the user sees |
|---|---|---|
| JS error in render (`render:error`) | yes (`stopOnError`) | printed after terminal restore |
| JS error in key handler (`handler:error`) | yes | printed |
| `uncaughtException` / `unhandledRejection` | yes (app listener also runs alongside opentui's) | printed |
| Solid render throw | `ErrorBoundary` → crash screen | visible crash screen |
| **Native session/sink error (opentui `handleError`)** | **no** | **nothing — silent `exit(0)`, error trapped in console cache** |
| **Error with `cliErrorMessage() === ""`** | printed but empty | **only a newline** |
| Worker crash restart / permanent death | logged to alt screen / stderr-in-alt-screen | lost on screen restore; exit code masked to 0 |
| Typed `exit`/`quit`/`:q`, `app.exit`, SIGHUP, update-complete | by design | silent quit (no reason) |

---

## Part (a): the crash itself

### Reproduction attempted — no crash found

PTY-driven end-to-end runs (bun 1.3.14, `packages/opencode`, mock OpenAI-compatible
provider, `OPENCODE_DISABLE_MODELS_FETCH=1` to bypass this sandbox's blocked
models.opencode.ai):

| Scenario | Result |
|---|---|
| 160×44 (codex/docked-sidebar layout), send from home → session, streamed reply | survived 37s+ |
| 80×24 (narrow overlay layout), 2 sends | survived |
| Mid-session resize 80→200, send after resize | survived |
| `tui.json` with `session.max_width: 90`, `message_max_width: 70` (numeric `maxWidth` path) | survived |
| Real tool call (bash) + tool result + code blocks + unicode + long wrapping lines | survived |
| Scroll up → "Jump to latest" absolute box (parent box changed by #879) → send again | survived (`exit_code: still-alive`) |
| Worker SIGSEGV mid-session (crash-restart 1/3) → send after restart | survived, restart worked |
| Repo project config (`.opencode/tui.json`, `.opencode/opencode.jsonc`) | survived |
| Full `packages/tui` suite (953 tests) + `bun typecheck` | green |

### What the evidence shows

1. **Every JS-level failure class prints** — demonstrated live: a boot-time server
   failure (models.dev fetch blocked in this sandbox) exited with
   `Error: Unexpected server error. Check server logs for details.` visible on the
   restored terminal via the `stopOnError` path.
2. **The UI commit (#879) contains no JS crash vector** — line-by-line review: layout
   arithmetic is clamped (`Math.max(20, …)`), all values are numbers (no NaN given a
   valid terminal width), prop types are valid, `SplitBorder.customBorderChars`'s
   object form is pre-existing and used in 10+ other call sites, `slashName` mapping and
   `enabled` booleans match existing patterns, and no component uses `SessionContext`
   outside the provider.
3. The failure classes that match "**crash with no terminal output**" are therefore
   the ones in the table above that show *nothing*. Ranked as candidates — **none was
   observed firing here, and the original failure was not reproduced, so this is a
   ranked hypothesis, not a confirmed root cause**:
   - **Native @opentui session/sink-layer failure** (B2) — strongest candidate: it is
     the only code-verified path that yields silent `exit(0)` with the error text left
     only in the console cache and the terminal restored cleanly. It is a candidate
     because it *would* produce the reported symptom, not because it was seen doing so.
   - **An error whose `cliErrorMessage` is `""`** (B3) — silent except a newline.
   - A no-arg `ExitProvider exit()` (typed `exit`/`quit`/`:q` at
     `component/prompt/index.tsx:1023`, `app.exit`, update-complete at `app.tsx:1202`,
     SIGHUP at `app.tsx:272`) — silent by design, none on a normal send path.
   - A raw native crash (SIGSEGV) of the TUI process — usually leaves a shell
     `Segmentation fault` line and a stuck alternate screen; fits "no output" less well
     than the silent-`exit(0)` paths.
4. The trigger is environment-dependent: this sandbox has **no user config, no logs, no
   provider, no prior runs** (log dir empty, no `tui.json`, no cores, dmesg clean), and
   none of the repro matrix above crashes. The specific input that trips it (user's
   terminal emulator, real provider streaming, message content, or config) is not
   present here. Which candidate actually fired can only be settled by capturing it —
   see the recipe below.

### Capture recipe for the next occurrence

Run the TUI with:

- `OPENCODE_PRINT_LOGS=1` (or `--print-logs`) — server/worker logs to stderr.
- `OTUI_DUMP_CAPTURES=1` — opentui dumps its console cache (where B2-trapped errors
  live) from the renderer exit handler.

### Recommended fixes (will make the actual crash visible next time)

1. **`app.tsx`**: on *any* renderer `destroy` — not only inside `stopOnError` — capture
   `renderer.console.getCachedLogs()` into `exit.consoleLogs`. Do **not** treat every
   reason-less destroy as a crash: intentional shutdowns also destroy the renderer
   without a reason (the SIGHUP handler's `destroyRenderer(renderer)`, reason-less
   `ExitProvider exit()` — which accepts an optional reason — update-complete, and
   typed `exit`/`quit`/`:q`). Mark those paths explicitly (e.g. an `exit.intentional`
   flag, set inside `ExitProvider`'s `exit()` whenever it is called without a reason
   and in the SIGHUP handler), and at shutdown synthesize a reason (e.g.
   `new Error("renderer destroyed unexpectedly")`) only when
   `exit.reason === undefined && !exit.intentional`. That surfaces the cached logs —
   and the underlying error — for genuine crashes (B1+B2) without printing a false
   crash on normal exits.
2. **`app.tsx:403`**: use `cliErrorMessage(...) || errorFormat(...)` so an empty string
   falls through to the formatted error (B3).
3. **`cli/cmd/tui.ts` + `worker-process.ts`**: **buffer** worker log messages instead
   of writing them immediately, and flush the buffer to stderr in `tui.ts` *after*
   `run()` completes — renderer destroyed, terminal restored — next to where the exit
   reason is printed. Writing immediately does not help regardless of the target: the
   current default logger already captured the pre-override `console.error` (which
   writes directly to stderr), but the write still happens while the alternate screen
   is active, so the bytes are hidden and discarded on restore — a
   `process.stderr.write` callback alone would be equally redundant. Also stop the TUI
   (not just `process.exitCode = 1`) when `onExit` fires so the worker-death notice
   cannot be masked by the trailing `process.exit(0)` (B4).
