---
"@rejelly/adapter-openai": patch
---

Send system instructions as the first developer message in OpenAI Responses requests to improve prompt cache reuse across turns. Chat Completions requests are unchanged.

`toOpenAIResponseInput` now includes system instructions in `input` instead of returning them separately. The optional `instructions` property is deprecated and reads as `undefined`. Use `input` directly.
