// Temporary #905 test-only preload, installed only in labelled ACP children.
import { appendFileSync } from "node:fs"
import { Agent } from "../../src/acp/agent"
import { stamp } from "./ci-timeout-probe"

const file = process.env.SILVERCODE_ACP_PROBE_FILE
const label = process.env.SILVERCODE_ACP_PROBE_LABEL
if (file && label) {
  const record = (phase: string) => {
    try {
      appendFileSync(file, `[ci-timeout-probe] ${stamp()} pid=${process.pid} ${label} ${phase}\n`)
    } catch {}
  }
  const original = Agent.prototype.initialize
  let waitingForInitialize = false
  Agent.prototype.initialize = function (params) {
    record("child.initialize:entry")
    waitingForInitialize = true
    return original.call(this, params).then((result) => {
      record("child.initialize:returned")
      return result
    })
  }

  // The fixture sends initialize as id 1 on a fresh connection. The SDK
  // writes one complete NDJSON message per chunk and passes a write callback.
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((...args: unknown[]) => {
    const [chunk, callback] = args
    if (waitingForInitialize && chunk instanceof Uint8Array && typeof callback === "function") {
      let matches = false
      try {
        const message = JSON.parse(new TextDecoder().decode(chunk))
        matches = message?.id === 1 && !("method" in message) && ("result" in message || "error" in message)
      } catch {}
      if (matches) {
        waitingForInitialize = false
        args[1] = (err?: Error | null) => {
          if (!err) record("child.initialize:write-callback")
          callback(err)
        }
      }
    }
    return Reflect.apply(write, process.stdout, args)
  }) as typeof process.stdout.write
}
