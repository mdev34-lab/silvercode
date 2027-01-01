#!/usr/bin/env bun
import { fileURLToPath } from "url"

const dir = fileURLToPath(new URL("..", import.meta.url))
process.chdir(dir)

import { $ } from "bun"
import path from "path"

import { createClient } from "@hey-api/openapi-ts"

const opencode = path.resolve(dir, "../../opencode")

await $`bun dev generate > ${dir}/openapi.json`.cwd(opencode)

const document = (await Bun.file("./openapi.json").json()) as {
  components?: { schemas?: Record<string, unknown> }
  [key: string]: unknown
}
const schemas = document.components?.schemas
if (schemas) {
  const reachable = new Set<string>()
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (typeof value !== "object" || value === null) return
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#/components/schemas/")) {
        const name = child.slice("#/components/schemas/".length)
        if (reachable.has(name)) continue
        reachable.add(name)
        visit(schemas[name])
      } else {
        visit(child)
      }
    }
  }
  visit({ ...document, components: { ...document.components, schemas: undefined } })
  for (const name of Object.keys(schemas)) {
    if (/^SessionNext\w+1$/.test(name) && !reachable.has(name)) delete schemas[name]
  }
  await Bun.write("./openapi.json", JSON.stringify(document))
}

await createClient({
  input: "./openapi.json",
  output: {
    path: "./src/v2/gen",
    tsConfigPath: path.join(dir, "tsconfig.json"),
    clean: true,
  },
  plugins: [
    {
      name: "@hey-api/typescript",
      exportFromIndex: false,
    },
    {
      name: "@hey-api/sdk",
      instance: "OpencodeClient",
      exportFromIndex: false,
      auth: false,
      paramsStructure: "flat",
    },
    {
      name: "@hey-api/client-fetch",
      exportFromIndex: false,
      baseUrl: "http://localhost:4096",
    },
  ],
})

const generatedTypes = await Bun.file("./src/v2/gen/types.gen.ts").text()
if (/export type SessionNext\w+1 =/.test(generatedTypes)) {
  throw new Error("Session history generated duplicate Session event variants")
}
const historyTypesPatched = generatedTypes.replace(
  /(export type V2SessionHistoryData = \{[\s\S]*?query\?: \{\s*limit\?: )string([;,]\s*after\?: )string/,
  "$1number$2number",
)
if (historyTypesPatched === generatedTypes) {
  throw new Error("Session history numeric query patch did not apply")
}
await Bun.write("./src/v2/gen/types.gen.ts", historyTypesPatched)

const generatedSdk = await Bun.file("./src/v2/gen/sdk.gen.ts").text()
const historySdkPatched = generatedSdk.replace(
  /(Get session history[\s\S]*?parameters: \{\s*sessionID: string[;,]\s*limit\?: )string([;,]\s*after\?: )string/,
  "$1number$2number",
)
if (historySdkPatched === generatedSdk) {
  throw new Error("Session history numeric SDK patch did not apply")
}
// The flattened client generator still emits optional method arguments for
// this required request body. Keep the method aligned with ProviderSetFreeModeData.
const freeModeSdkPatched = historySdkPatched.replace(
  /(public setFreeMode<ThrowOnError extends boolean = false>\(\s*)parameters\?: (\{\s*directory\?: string[;,]\s*workspace\?: string[;,]\s*)enabled\?: boolean([;,]\s*)pins\?: Array<string>/,
  "$1parameters: $2enabled: boolean$3pins: Array<string>",
)
if (freeModeSdkPatched === historySdkPatched) {
  throw new Error("Free Mode required body SDK patch did not apply")
}
await Bun.write("./src/v2/gen/sdk.gen.ts", freeModeSdkPatched)

// Patch a @hey-api/openapi-ts codegen bug: SseFn incorrectly passes the
// endpoint's TError into the second generic of ServerSentEventsResult, which
// is the AsyncGenerator's TReturn slot. Iterator return values have nothing
// to do with HTTP errors, and any consumer that calls `.return()` or returns
// from a mock generator gets type-checked against the wrong shape. Drop the
// arg so TReturn defaults to void.
const sseTypesPath = "./src/v2/gen/client/types.gen.ts"
const sseTypesFile = Bun.file(sseTypesPath)
const sseTypesSource = await sseTypesFile.text()
const sseTypesPatched = sseTypesSource.replace(
  "=> Promise<ServerSentEventsResult<TData, TError>>",
  "=> Promise<ServerSentEventsResult<TData>>",
)
if (sseTypesPatched === sseTypesSource) {
  throw new Error(`SseFn patch did not apply; @hey-api/openapi-ts output may have changed (${sseTypesPath})`)
}
await Bun.write(sseTypesPath, sseTypesPatched)

// Patch #435: the generated SSE parser yields parsed JSON cast to the event
// type unchecked, so a syntactically valid frame with missing or changed
// fields reached subscribers as a real event. Two parts: the parser reports
// a rejected frame through onSseError and skips it (a throw through the
// existing call path would be caught as a connection error and reconnect-
// replay the same bad frame forever), and both v2 event subscriptions pass
// an envelope validator that rejects frames whose payload is not a shaped
// event. The patches run on the raw generator output, so they match with
// flexible whitespace and let the prettier pass below normalize the result;
// keep them in sync with the committed generated files.
const sseParserPath = "./src/v2/gen/core/serverSentEvents.gen.ts"
const sseParserSource = await Bun.file(sseParserPath).text()
const sseParserValidated = sseParserSource.replace(
  /if \(responseValidator\) \{\s*await responseValidator\(data\);?\s*\}/,
  `if (responseValidator) {
                  // HAND-EDIT (#435, reapplied by script/build.ts): a
                  // malformed event is a bad frame, not a dead connection.
                  // Report it through onSseError and skip the frame; throwing
                  // here would be caught below as a connection error and
                  // trigger a reconnect that replays the same bad frame
                  // forever.
                  try {
                    await responseValidator(data)
                  } catch (error) {
                    onSseError?.(error)
                    continue
                  }
                }`,
)
if (sseParserValidated === sseParserSource) {
  throw new Error(`SSE frame-validation patch did not apply; @hey-api/openapi-ts output may have changed (${sseParserPath})`)
}
const sseParserSleepPatched = sseParserValidated.replace(
  /const sleep =\s*sseSleepFn \?\?\s*\(\(ms: number\) => new Promise\(\(resolve\) => setTimeout\(resolve, ms\)\)\);?/,
  `const sleep =
    sseSleepFn ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
      }))`,
)
if (sseParserSleepPatched === sseParserValidated) {
  throw new Error(`SSE sleep unref patch did not apply; @hey-api/openapi-ts output may have changed (${sseParserPath})`)
}
const sseParserPatched = sseParserSleepPatched.replace(
  /onSseError\?\.\(error\);?\s*if \(\s*sseMaxRetryAttempts !== undefined &&\s*attempt >= sseMaxRetryAttempts\s*\) \{\s*break;?\s*(?:\/\/[^\n]*)?\s*\}\s*(?:\/\/[^\n]*\s*)?const backoff = Math\.min\(\s*retryDelay \* 2 \*\* \(attempt - 1\),\s*sseMaxRetryDelay \?\? 30000,?\s*\);?\s*await sleep\(backoff\);?/,
  `onSseError?.(error)

        // HAND-EDIT (#555, reapplied by script/build.ts): break immediately
        // when aborted, and wake an active retry backoff on abort so callers
        // cancelling a disconnected stream do not wait for the 3s-30s sleep.
        if (signal.aborted) break

        if (sseMaxRetryAttempts !== undefined && attempt >= sseMaxRetryAttempts) {
          break // stop after firing error
        }

        // exponential backoff: double retry each attempt, cap at 30s
        const backoff = Math.min(retryDelay * 2 ** (attempt - 1), sseMaxRetryDelay ?? 30000)
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort)
            resolve()
          }
          signal.addEventListener("abort", onAbort, { once: true })
          void sleep(backoff).finally(() => {
            signal.removeEventListener("abort", onAbort)
            resolve()
          })
        })`,
)
if (sseParserPatched === sseParserSleepPatched) {
  throw new Error(`SSE abort-backoff patch did not apply; @hey-api/openapi-ts output may have changed (${sseParserPath})`)
}
await Bun.write(sseParserPath, sseParserPatched)

const sseSdkPath = "./src/v2/gen/sdk.gen.ts"
const sseSdkSource = await Bun.file(sseSdkPath).text()
const wireValidator = (match: string, quote: string, gap: string, comma: string) =>
  match.replace(/\.\.\.options,?/, `responseValidator: validateSseEvent,${gap}...options${comma}`)
const sseSdkPatched = sseSdkSource
  .replace(
    /export class Global extends HeyApiClient \{/,
    `// HAND-EDIT (#435, reapplied by script/build.ts): runtime envelope check
// for SSE events. The generated SSE parser casts parsed JSON to the event
// type unchecked, so both event subscriptions reject frames that are not a
// shaped event (instance events carry a top-level type, global events wrap
// it in payload; a bad frame is reported through onSseError and skipped,
// the stream continues).
const validateSseEvent = async (data: unknown) => {
  if (typeof data !== "object" || data === null) {
    const preview = JSON.stringify(data)?.slice(0, 200)
    throw new Error(\`Malformed SSE event frame: \${preview}\`)
  }
  // Instance events carry a top-level type; global events wrap it in payload.
  const envelope = data as { type?: unknown; payload?: { type?: unknown } }
  if (typeof envelope.type !== "string" && typeof envelope.payload?.type !== "string") {
    const preview = JSON.stringify(data)?.slice(0, 200)
    throw new Error(\`Malformed SSE event frame: \${preview}\`)
  }
}

export class Global extends HeyApiClient {`,
  )
  .replace(/url: (["'])\/global\/event\1,(\s*)\.\.\.options(,?)/, wireValidator)
  .replace(/url: (["'])\/event\1,(\s*)\.\.\.options(,?)/, wireValidator)
if (
  !sseSdkPatched.includes("const validateSseEvent") ||
  (sseSdkPatched.match(/responseValidator: validateSseEvent/g) ?? []).length !== 2
) {
  throw new Error(`SSE event-validator SDK patch did not apply; @hey-api/openapi-ts output may have changed (${sseSdkPath})`)
}
await Bun.write(sseSdkPath, sseSdkPatched)

await $`bun prettier --write src/gen`
await $`bun prettier --write src/v2`
await $`rm -rf dist`
await $`bun tsc`
await $`rm openapi.json`
