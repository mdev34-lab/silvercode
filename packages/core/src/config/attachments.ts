export * as ConfigAttachments from "./attachments"

import { Schema } from "effect"
import { PositiveInt } from "../schema"

export class Image extends Schema.Class<Image>("ConfigV2.Attachments.Image")({
  auto_resize: Schema.Boolean.pipe(Schema.optional),
  max_width: PositiveInt.pipe(Schema.optional),
  max_height: PositiveInt.pipe(Schema.optional),
  max_base64_bytes: PositiveInt.pipe(Schema.optional),
}) {}

/**
 * Rolling inline-media budgets for audio and video.
 *
 * Audio and video are much larger than images and far rarer, so they get a
 * budget of their own: the newest items stay, and older ones are replaced by a
 * removal marker once the request passes `trigger`. The cut only moves when a
 * *new* item arrives, so the replaced prefix — and therefore the provider's
 * prompt cache — stays stable between cuts.
 *
 * `max_items` is per kind; `max_bytes` counts inline base64 characters across
 * both kinds together. Both are enforced by `SessionMedia.bound`.
 */
export class Media extends Schema.Class<Media>("ConfigV2.Attachments.Media")({
  trigger_bytes: PositiveInt.pipe(Schema.optional),
  target_bytes: PositiveInt.pipe(Schema.optional),
  trigger_items: PositiveInt.pipe(Schema.optional),
  target_items: PositiveInt.pipe(Schema.optional),
}) {}

export class Info extends Schema.Class<Info>("ConfigV2.Attachments")({
  image: Image.pipe(Schema.optional),
  media: Media.pipe(Schema.optional),
}) {}
