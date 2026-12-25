import { describe, expect } from "bun:test"
import type {
  CloseSessionResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  ResumeSessionResponse,
} from "@agentclientprotocol/sdk"
import { Duration, Effect } from "effect"
import { phase } from "../../lib/ci-timeout-probe"
import { cliIt } from "../../lib/cli-process"
import { expectOk, selectConfigOption } from "./acp-test-client"
import { createAcpClient, initialize, newSession, verifierConfig } from "./helpers"

describe("opencode acp lifecycle subprocess", () => {
  cliIt.live(
    "stdin EOF exits cleanly",
    ({ opencode }) =>
      Effect.gen(function* () {
        const acp = yield* opencode.acp()
        acp.close()

        // Windows spawn plus startup teardown is 5-20x POSIX, so give the
        // clean-exit path room; the assertion is exit 0, not speed (#505).
        const code = yield* Effect.promise(() => acp.exited).pipe(Effect.timeout(Duration.seconds(15)))
        expect(code).toBe(0)
      }),
    60_000,
  )

  cliIt.live(
    "close capability and close request",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const acp = yield* createAcpClient(
          { opencode },
          { OPENCODE_CONFIG_CONTENT: JSON.stringify(verifierConfig(llm.url)) },
          "acp-close",
        )
        const initialized = yield* phase("acp-close", "rpc.initialize", initialize(acp))
        expect(initialized.agentCapabilities?.sessionCapabilities?.close).toEqual({})

        const session = yield* phase("acp-close", "rpc.session/new", newSession(acp, home))
        expectOk(
          yield* phase(
            "acp-close",
            "rpc.session/close",
            acp.request<CloseSessionResponse>("session/close", { sessionId: session.sessionId }),
          ),
        )
      }),
    60_000,
  )

  cliIt.live(
    "loadSession capability and load request return session config options",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const acp = yield* createAcpClient(
          { opencode },
          { OPENCODE_CONFIG_CONTENT: JSON.stringify(verifierConfig(llm.url)) },
          "acp-load",
        )
        const initialized = yield* phase("acp-load", "rpc.initialize", initialize(acp))
        expect(initialized.agentCapabilities?.loadSession).toBe(true)
        const session = yield* phase("acp-load", "rpc.session/new", newSession(acp, home))
        const loaded = expectOk(
          yield* phase(
            "acp-load",
            "rpc.session/load",
            acp.request<LoadSessionResponse>("session/load", {
              cwd: home,
              sessionId: session.sessionId,
              mcpServers: [],
            }),
          ),
        )

        expect(selectConfigOption(loaded.configOptions, "model")?.category).toBe("model")
      }),
    60_000,
  )

  cliIt.live(
    "list request includes a live ACP-created session",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const acp = yield* createAcpClient(
          { opencode },
          { OPENCODE_CONFIG_CONTENT: JSON.stringify(verifierConfig(llm.url)) },
          "acp-list",
        )
        yield* phase("acp-list", "rpc.initialize", initialize(acp))
        const session = yield* phase("acp-list", "rpc.session/new", newSession(acp, home))
        const listed = expectOk(
          yield* phase(
            "acp-list",
            "rpc.session/list",
            acp.request<ListSessionsResponse>("session/list", { cwd: home }),
          ),
        )

        expect(listed.sessions.some((item) => item.sessionId === session.sessionId)).toBe(true)
      }),
    60_000,
  )

  cliIt.live(
    "resume capability advertisement",
    ({ opencode }) =>
      Effect.gen(function* () {
        const initialized = yield* initialize(yield* createAcpClient({ opencode }))

        expect(initialized.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
      }),
    60_000,
  )

  cliIt.live(
    "resume request returns session config options",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const acp = yield* createAcpClient(
          { opencode },
          { OPENCODE_CONFIG_CONTENT: JSON.stringify(verifierConfig(llm.url)) },
        )
        yield* initialize(acp)
        const session = yield* newSession(acp, home)
        const resumed = expectOk(
          yield* acp.request<ResumeSessionResponse>("session/resume", {
            cwd: home,
            sessionId: session.sessionId,
            mcpServers: [],
          }),
        )

        expect(selectConfigOption(resumed.configOptions, "model")?.category).toBe("model")
      }),
    60_000,
  )
})
