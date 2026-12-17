# @rejelly/devtool

## 0.2.0

### Minor Changes

- ### Review traces and execution exports

  - Upload and retrieve image attachments with SHA-256 deduplication and SQLite storage. Resolve attachment references in the execution UI without changing Core events or model inputs. ([#136](https://github.com/waht41/rejelly/pull/136))
  - Choose whether copied Markdown and file exports include system messages and turn results. Exclude results by default to avoid duplicate text and remember both preferences in the browser. ([#134](https://github.com/waht41/rejelly/pull/134), [#137](https://github.com/waht41/rejelly/pull/137))

### Patch Changes

- ### Execution history and inspectors

  - Preserve generation details when host events arrive late. ([#135](https://github.com/waht41/rejelly/pull/135))
  - Expand and copy long attributes and errors in Span and RunWith inspectors, and restore scrolling in their overview tabs. ([#138](https://github.com/waht41/rejelly/pull/138), [#163](https://github.com/waht41/rejelly/pull/163))
- Updated dependencies:
  - @rejelly/core@0.2.2
  - @rejelly/adapter-openai@0.2.2

## 0.1.2

### Patch Changes

- Updated dependencies:
  - @rejelly/core@0.2.1
  - @rejelly/adapter-openai@0.2.1

## 0.1.1

### Patch Changes

- ### Devtool
  
  - Preserve assistant tool calls and matching tool results when rebuilding Ask AI history so conversations continue correctly after completed tool rounds. ([#53](https://github.com/waht41/rejelly/pull/53))
  - Display model tokens, token details, provider, and model attribution for LLM-backed tools while preserving nested attribution in SQLite summaries without double-counting totals. ([#64](https://github.com/waht41/rejelly/pull/64))
- Updated dependencies:
  - @rejelly/core@0.2.0
  - @rejelly/adapter-openai@0.2.0

## 0.1.0

Initial public release.
