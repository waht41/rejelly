---
"@rejelly/evil-jelly": patch
---

### Model and conversation runtime

- Keep interactive sessions open after interruptions and model failures. Use `/continue` to recover the original turn without increasing user-turn counts. ([#122](https://github.com/waht41/rejelly/pull/122), [#128](https://github.com/waht41/rejelly/pull/128), [#129](https://github.com/waht41/rejelly/pull/129))
- Streamline the coding agent prompt and clarify task scope and protection of existing work. ([#124](https://github.com/waht41/rejelly/pull/124))
- Preserve image metadata and frozen input origins across snapshots and continuation. ([#126](https://github.com/waht41/rejelly/pull/126))
- Retry transient failures before output from the latest checkpoint without rerunning completed tools. ([#127](https://github.com/waht41/rejelly/pull/127))
- Report the original message count after manual compaction and preserve pending retries and the latest committed context across model failures. ([#131](https://github.com/waht41/rejelly/pull/131), [#149](https://github.com/waht41/rejelly/pull/149))
- Use committed history and structured tool outcomes to avoid duplicate recovery prompts and warn about interrupted or uncertain tool results. ([#146](https://github.com/waht41/rejelly/pull/146), [#161](https://github.com/waht41/rejelly/pull/161))
- Persist bounded, credential-redacted model failure diagnostics in sessions without requiring a Review trace. ([#147](https://github.com/waht41/rejelly/pull/147))
- Allow five minutes for response headers and separately five minutes between protocol events so queued requests are not cancelled after 30 seconds. ([#151](https://github.com/waht41/rejelly/pull/151))
