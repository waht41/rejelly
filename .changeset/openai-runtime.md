---
"@rejelly/adapter-openai": patch
---

### Tool schemas and streaming responses

- Add an explicit object root type to tool schemas whose union branches are all objects. ([#133](https://github.com/waht41/rejelly/pull/133))
- Preserve Responses stream failures in the error cause chain and classify known upstream error codes. ([#147](https://github.com/waht41/rejelly/pull/147))
- Support separate response-header and stream idle timeouts in both protocols while preserving cancellation and retry boundaries. ([#151](https://github.com/waht41/rejelly/pull/151))
