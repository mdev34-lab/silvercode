import { SessionTitle } from "@opencode-ai/core/util/session-title"

export function isDefaultTitle(title: string) {
  return SessionTitle.isDefault(title)
}
