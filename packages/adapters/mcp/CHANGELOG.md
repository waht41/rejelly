# @rejelly/adapter-mcp

## 0.2.1

### Patch Changes

- ### MCP bridge compatibility

  - Default to the SDK object signature without retrying failed calls to guess their signature. Set `callToolStyle: "positional"` for legacy clients. Preserve dynamic arguments and structured results, support paginated prompt lists and detect cursor cycles. ([#140](https://github.com/waht41/rejelly/pull/140))
  - Validate explicitly declared JSON Schema Draft-07 and Draft 2019-09 tool inputs with the matching dialect while retaining Draft 2020-12 as the default. ([#140](https://github.com/waht41/rejelly/pull/140))
- Updated dependencies:
  - @rejelly/core@0.2.2

## 0.2.0

### Minor Changes

- ### MCP adapter
  
  - Expose shared MCP gateway contracts, normalized tool catalogs, lifecycle support, and named adapter errors for dynamic MCP runtimes. ([#40](https://github.com/waht41/rejelly/pull/40))

### Patch Changes

- Updated dependencies:
  - @rejelly/core@0.2.0

## 0.1.0

Initial public release.
