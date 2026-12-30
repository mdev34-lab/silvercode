# FreeAI

FreeAI is an OpenAI-compatible provider for free models. Create a key at
<https://www.freeai.com/settings/api>, then use `/connect` and select **FreeAI**,
or set `FREEAI_API_KEY` in the environment before starting Silvercode. The
provider's default endpoint is `https://www.freeai.com/api/v1`.

Silvercode requests the authenticated `/models` endpoint when the provider
instance initializes. Select any returned model in the model picker; its full
ID, including any namespace and suffix, is sent unchanged. Restart Silvercode
(or reconnect the provider) to refresh the instance after the catalog changes.
User-configured models remain subject to Silvercode's normal model configuration
and allow/deny lists. A failed discovery request does not create a cached or
invented catalog.

FreeAI describes three Auto routes: coding, fast, and reasoning. Its API example
uses `auto/coding:free`, and its homepage also lists `auto/chat:free` and
`auto/reasoning:free`. Silvercode does not assume those IDs are present or
substitute them for the IDs returned by the authenticated API. The wider
catalog on FreeAI's models page includes models it may route in the future;
that list is not used for discovery.

All FreeAI models are displayed as free, consistent with FreeAI's stated
free-only pricing. Where discovery does not provide capability or token limit
metadata, Silvercode does not infer it from a model name. The original model
record is retained in the model metadata for clients. Unknown token limits
are represented as zero (unknown); users may configure known limits and
capabilities using Silvercode's normal provider model settings.
