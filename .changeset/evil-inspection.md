---
"@rejelly/evil-jelly": minor
---

### Sessions and inspection

- Show host policy, Auto mode and manual approval decisions in tool transcripts, and include fuzzy path and web search queries in tool logs. ([#118](https://github.com/waht41/rejelly/pull/118), [#139](https://github.com/waht41/rejelly/pull/139))
- Distinguish zero cache reads from missing usage data in `evil inspect --models`. ([#119](https://github.com/waht41/rejelly/pull/119))
- Use portable session stores for interactive and headless runs and emit versioned `--result-json` summaries for headless evaluations. ([#120](https://github.com/waht41/rejelly/pull/120))
- Avoid duplicate streamed assistant and tool output in headless logs. ([#121](https://github.com/waht41/rejelly/pull/121))
- Inspect V2/V3 JSONL sessions directly in read-only mode with `evil inspect --file <path>`. ([#125](https://github.com/waht41/rejelly/pull/125))
- Restore ordered message inputs from current traces with `--mock-inputs`. ([#142](https://github.com/waht41/rejelly/pull/142))
