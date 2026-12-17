---
"@rejelly/adapter-mcp": patch
---

### MCP bridge compatibility

- Default to the SDK object signature without retrying failed calls to guess their signature. Set `callToolStyle: "positional"` for legacy clients. Preserve dynamic arguments and structured results, support paginated prompt lists and detect cursor cycles. ([#140](https://github.com/waht41/rejelly/pull/140))
- Validate explicitly declared JSON Schema Draft-07 and Draft 2019-09 tool inputs with the matching dialect while retaining Draft 2020-12 as the default. ([#140](https://github.com/waht41/rejelly/pull/140))
