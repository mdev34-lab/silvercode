import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { type SessionV1 } from "@opencode-ai/core/v1/session"
import { chatContinuationPart, isChatContinuationPart } from "@opencode-ai/schema/chat-continuation"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const context = "Extra context from the local plugin."
const plugin = Layer.mock(Plugin.Service)({
  trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) =>
    Effect.sync(() => {
      if (name !== "chat.message") return output
      const { message, parts } = output as { message: SessionV1.User; parts: SessionV1.Part[] }
      if (parts.some(isChatContinuationPart)) {
        parts.push({
          id: PartID.ascending(),
          sessionID: message.sessionID,
          messageID: message.id,
          type: "text",
          text: context,
        })
      }
      return output
    }),
  list: () => Effect.succeed([]),
  init: () => Effect.void,
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      SessionPrompt.node,
      Session.node,
      Provider.node,
      SessionProjector.node,
      Database.node,
      EventV2Bridge.node,
      CrossSpawnSpawner.node,
    ]),
    [
      [Plugin.node, plugin],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
    ],
  ),
)

it.instance(
  "continues when a chat.message plugin appends a part before persistence",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const provider = yield* Provider.Service
      const session = yield* sessions.create({ title: "Plugin continuation" })
      const providerID = ProviderV2.ID.make("test")
      const modelID = ModelV2.ID.make("test-model")
      const marker = chatContinuationPart("command")
      yield* prompt.prompt({ sessionID: session.id, model: { providerID, modelID }, noReply: true, parts: [marker] })

      const messages = yield* sessions.messages({ sessionID: session.id })
      expect(messages).toHaveLength(1)
      expect(messages[0].parts).toEqual([
        expect.objectContaining(marker),
        expect.objectContaining({ type: "text", text: context }),
      ])
      const model = yield* provider.getModel(providerID, modelID)
      expect(yield* MessageV2.toModelMessagesEffect(messages, model)).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Continue from where you left off." },
            { type: "text", text: context },
          ],
        },
      ])
    }),
  {
    config: {
      provider: {
        test: { name: "Test", npm: "@ai-sdk/openai-compatible", models: { "test-model": { name: "Test Model" } } },
      },
    },
  },
)
