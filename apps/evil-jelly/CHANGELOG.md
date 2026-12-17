# @rejelly/evil-jelly

## 0.4.0

### Minor Changes

- ### Sessions and inspection

  - Show host policy, Auto mode and manual approval decisions in tool transcripts, and include fuzzy path and web search queries in tool logs. ([#118](https://github.com/waht41/rejelly/pull/118), [#139](https://github.com/waht41/rejelly/pull/139))
  - Distinguish zero cache reads from missing usage data in `evil inspect --models`. ([#119](https://github.com/waht41/rejelly/pull/119))
  - Use portable session stores for interactive and headless runs and emit versioned `--result-json` summaries for headless evaluations. ([#120](https://github.com/waht41/rejelly/pull/120))
  - Avoid duplicate streamed assistant and tool output in headless logs. ([#121](https://github.com/waht41/rejelly/pull/121))
  - Inspect V2/V3 JSONL sessions directly in read-only mode with `evil inspect --file <path>`. ([#125](https://github.com/waht41/rejelly/pull/125))
  - Restore ordered message inputs from current traces with `--mock-inputs`. ([#142](https://github.com/waht41/rejelly/pull/142))
- ### Terminal and interactive experience

  - Profile keyboard input, React commits and Ink frame timing separately, and raise the frame-rate limit to 60 FPS. ([#113](https://github.com/waht41/rejelly/pull/113))
  - Browse and search past answers with Ctrl+T or `/transcript`, copy complete replies and press `p` to read or copy the original question. ([#141](https://github.com/waht41/rejelly/pull/141))
  - Withdraw a submission before visible output or committed tool progress. Restore its tokens and attachments ahead of the current draft without losing newer input. ([#148](https://github.com/waht41/rejelly/pull/148))
  - Open tool and answer browsers in an alternate screen to preserve scrollback, and correct tool transcript viewport sizing. ([#155](https://github.com/waht41/rejelly/pull/155))
  - Ring the interactive terminal bell for approval requests and when turns lasting at least 10 seconds finish or fail. ([#165](https://github.com/waht41/rejelly/pull/165))
  - Use `/schedule` for one-off timers and recurring cron wakeups. Wakeups queue behind active work; `/clear`, `/resume` and exit clear schedules. ([#167](https://github.com/waht41/rejelly/pull/167))
- ### Workspace and command tools

  - Allow targeted exact and bounded replacements in large UTF-8 source files. ([#123](https://github.com/waht41/rejelly/pull/123))
  - Allow explicit reads, bounded searches and reviewed edits in `.agents` and `.cursor`. ([#130](https://github.com/waht41/rejelly/pull/130))
  - List directories breadth-first and support bounded discovery in explicitly selected ignored dependency directories. ([#132](https://github.com/waht41/rejelly/pull/132))
  - Limit `read_webpage` previews to 32 KiB and save longer cleaned pages as Markdown. Search individual files up to 16 MiB with `grep`. ([#143](https://github.com/waht41/rejelly/pull/143))
  - Replace JS/TS-only AST tools in coding and audit agents with file search and targeted reads. Audit's internal AST analysis is unchanged. ([#150](https://github.com/waht41/rejelly/pull/150))
  - Grant external directory access once, for the session or persistently for the project. Recursive deletion still requires separate confirmation. User settings changes require one-off human diff approval even in Auto mode. ([#152](https://github.com/waht41/rejelly/pull/152))
  - Raise the `run_command` limit to 20,000 characters. ([#158](https://github.com/waht41/rejelly/pull/158))
  - Isolate agent scratch files and webpage snapshots by session in the project's system-temp workspace. ([#159](https://github.com/waht41/rejelly/pull/159), [#160](https://github.com/waht41/rejelly/pull/160))
  - Simplify command results, save long output in session temp and report capture loss beyond the shared 8 MiB stdout/stderr budget. Log filenames may include arguments from the first 40 command characters. ([#161](https://github.com/waht41/rejelly/pull/161))
  - Reject local raster images with invalid or mismatched headers in `view_image`. ([#166](https://github.com/waht41/rejelly/pull/166))

### Patch Changes

- ### CLI behavior

  - Render fenced code blocks in lists, CJK emphasis next to punctuation and numeric ranges such as `16~32` correctly. ([#117](https://github.com/waht41/rejelly/pull/117), [#156](https://github.com/waht41/rejelly/pull/156), [#168](https://github.com/waht41/rejelly/pull/168))
  - Fix user-message backgrounds, line wrapping and caret alignment when pasting tabs. ([#144](https://github.com/waht41/rejelly/pull/144), [#145](https://github.com/waht41/rejelly/pull/145))
  - Bundle a single production React runtime and prebundle schema parsers to reduce startup overhead and prevent timing-buffer growth. ([#153](https://github.com/waht41/rejelly/pull/153))
  - Show width-aware pending input previews instead of silently cropping submissions. ([#154](https://github.com/waht41/rejelly/pull/154))
  - Bound transient frames during terminal resizing and keep the composer caret in sync. ([#157](https://github.com/waht41/rejelly/pull/157))
  - Keep `/resume` choices visible and aligned with keyboard focus. ([#164](https://github.com/waht41/rejelly/pull/164))
- ### Model and conversation runtime

  - Keep interactive sessions open after interruptions and model failures. Use `/continue` to recover the original turn without increasing user-turn counts. ([#122](https://github.com/waht41/rejelly/pull/122), [#128](https://github.com/waht41/rejelly/pull/128), [#129](https://github.com/waht41/rejelly/pull/129))
  - Streamline the coding agent prompt and clarify task scope and protection of existing work. ([#124](https://github.com/waht41/rejelly/pull/124))
  - Preserve image metadata and frozen input origins across snapshots and continuation. ([#126](https://github.com/waht41/rejelly/pull/126))
  - Retry transient failures before output from the latest checkpoint without rerunning completed tools. ([#127](https://github.com/waht41/rejelly/pull/127))
  - Report the original message count after manual compaction and preserve pending retries and the latest committed context across model failures. ([#131](https://github.com/waht41/rejelly/pull/131), [#149](https://github.com/waht41/rejelly/pull/149))
  - Use committed history and structured tool outcomes to avoid duplicate recovery prompts and warn about interrupted or uncertain tool results. ([#146](https://github.com/waht41/rejelly/pull/146), [#161](https://github.com/waht41/rejelly/pull/161))
  - Persist bounded, credential-redacted model failure diagnostics in sessions without requiring a Review trace. ([#147](https://github.com/waht41/rejelly/pull/147))
  - Allow five minutes for response headers and separately five minutes between protocol events so queued requests are not cancelled after 30 seconds. ([#151](https://github.com/waht41/rejelly/pull/151))
- Updated dependencies:
  - @rejelly/core@0.2.2
  - @rejelly/adapter-mcp@0.2.1
  - @rejelly/adapter-openai@0.2.2

## 0.3.0

### Minor Changes

- ### Documentation audits
  
  - Allow doc-drift mappings to select the Markdown heading depth used for audit candidates, include the Evil Jelly README in the audit map, and checkpoint reports and ledger updates as each evaluator settles. ([#82](https://github.com/waht41/rejelly/pull/82))
  - Correct audited API and behavior documentation across Evil Jelly and Rejelly in two follow-up passes. ([#85](https://github.com/waht41/rejelly/pull/85), [#108](https://github.com/waht41/rejelly/pull/108))
  - Add configurable evaluator timeouts, surface evaluator failures alongside acceptable findings, and expose the Review trace ID as soon as an Audit starts. ([#105](https://github.com/waht41/rejelly/pull/105))
  - Skip TypeScript checks for JavaScript clone seeds, validate doc-drift implementation mappings, and retain changed content hashes until their seeds are evaluated. ([#106](https://github.com/waht41/rejelly/pull/106))
- ### Sessions and inspection
  
  - Persist completed model and tool call facts with prompt-composition metrics, token usage, transport retries, and owner-reported tool outcomes. ([#87](https://github.com/waht41/rejelly/pull/87))
  - Add `evil inspect` for durable session journals with Session and Turn summaries, waterfalls, segment and checkpoint drill-down, and model and tool call details. ([#88](https://github.com/waht41/rejelly/pull/88))
  - Add Session- and Turn-level Tool call aggregation, per-Tool drill-down, unused Tool visibility, direct ToolCall inspection, and unified `--tools [selector]` and `--models [selector]` options. ([#95](https://github.com/waht41/rejelly/pull/95))
  - Add grep-specific `evil inspect --tools grep` diagnostics with search-output metrics, expansion analysis, truncation visibility, and richer largest-call details. ([#97](https://github.com/waht41/rejelly/pull/97))
  - Add Session-global `TCn` addresses to Tool Call inspection and allow `evil inspect --tools` to select calls by address or persisted ToolCall ID. ([#103](https://github.com/waht41/rejelly/pull/103))
  - Display the model prompt cache rate in conversation session summaries and refresh the summary after `/compress` changes the active context. ([#110](https://github.com/waht41/rejelly/pull/110))
- ### Terminal and interactive experience
  
  - Support Alt+V image attachment from copied image files on Windows, Windows clipboard access from WSL, and native Wayland/X11 clipboards on Linux while preserving image MIME types and temporary-file cleanup. ([#92](https://github.com/waht41/rejelly/pull/92))
  - Show in-flight tool calls in `/expand-tool` with their arguments and live output, retain a byte-bounded running transcript, and preserve selection as calls update and complete. ([#94](https://github.com/waht41/rejelly/pull/94))
  - Decode Git-style quoted UTF-8 paths when rendering reviewed diffs so Chinese and other non-ASCII filenames remain readable. ([#101](https://github.com/waht41/rejelly/pull/101))
- ### Workspace and command tools
  
  - Make `edit_file` validate requested edits atomically per file, report every invalid block, preserve conflict-free file updates, and support bounded replacements between unique start and end anchors. ([#81](https://github.com/waht41/rejelly/pull/81))
  - Render grep results as merged per-file snippets and return compact source-order AST document outlines with export filtering. ([#86](https://github.com/waht41/rejelly/pull/86))
  - Allow the `grep` tool's `directory` parameter to accept a concrete file path as a single-file search fallback. ([#93](https://github.com/waht41/rejelly/pull/93))
  - Limit individual command-output lines to 16 KiB before applying the total output cap, preserving UTF-8 boundaries and both ends of oversized lines. ([#98](https://github.com/waht41/rejelly/pull/98))
  - Consolidate AST workspace tools into `ast_document_symbols`, `ast_workspace_symbols`, and `ast_read_symbol_code`, remove unused heuristic tools, and render compact readable text instead of JSON-escaped payloads. ([#100](https://github.com/waht41/rejelly/pull/100))
  - Make `grep` searches literal by default, add an explicit regex mode, validate expressions before backend selection, and report native search failures accurately. ([#104](https://github.com/waht41/rejelly/pull/104))

### Patch Changes

- ### CLI behavior
  
  - Fail fast on unknown, cross-command, and missing-value CLI arguments by scoping options to their owning commands and running CAC structural validation before command-specific parsing. ([#102](https://github.com/waht41/rejelly/pull/102))
- ### Model and conversation runtime
  
  - Scope cancellation to the active conversation, agent, turn, or tool operation so interrupting in-flight work does not discard unrelated conversation state or newly submitted user input. ([#83](https://github.com/waht41/rejelly/pull/83))
  - Recover interactive sessions from transient network failures and expose retry backoff, active attempts, and stable failure reasons in the runtime status bar. ([#90](https://github.com/waht41/rejelly/pull/90))
- Updated dependencies:
  - @rejelly/core@0.2.1
  - @rejelly/adapter-openai@0.2.1
  - @rejelly/adapter-mcp@0.2.0

## 0.2.0

### Minor Changes

- ### Model and agent runtime
  
  - Give Evil Jelly an explicit identity and built-in CLI capability discovery. ([#1](https://github.com/waht41/rejelly/pull/1))
  - Replace Bing scraping with opt-in provider-backed web search while retaining direct webpage reads. ([#4](https://github.com/waht41/rejelly/pull/4))
  - Forward configurable reasoning effort to OpenAI-compatible providers. ([#26](https://github.com/waht41/rejelly/pull/26))
  - Add OpenAI Responses-compatible web search, OpenRouter source handling, proxy routing, and provider-reported usage accounting. ([#65](https://github.com/waht41/rejelly/pull/65))
  - Prevent nested retry layers from amplifying transient model failures, and add bounded jitter while honoring `Retry-After`. ([#72](https://github.com/waht41/rejelly/pull/72))
  - Show progress while tool-call arguments stream, including tool names, accumulated size, and long-running elapsed time. ([#74](https://github.com/waht41/rejelly/pull/74))
  - Add explicit Chat Completions or Responses protocol selection, persisted native provider state, detailed token budgets, protocol status, and bounded request setup. ([#77](https://github.com/waht41/rejelly/pull/77))
  - Keep the composer and safe local commands available during active turns while queueing model steers and rejecting unsafe concurrent session commands. ([#78](https://github.com/waht41/rejelly/pull/78))
- ### Sessions, prompts, and context
  
  - Keep workspace instructions and compaction payloads directly copyable inside stable XML-like boundaries. ([#17](https://github.com/waht41/rejelly/pull/17))
  - Resume compacted sessions without exposing internal bridge messages, and preserve structured attachment summaries in user-facing transcripts. ([#19](https://github.com/waht41/rejelly/pull/19))
  - Bound retained compaction context, scale retention to model windows, replace file bodies with references, and retain recent images according to estimated cost. ([#21](https://github.com/waht41/rejelly/pull/21))
  - Store sessions in append-only JSONL logs with single-writer protection, interrupted-turn recovery, content-addressed image blobs, and conservative legacy migration. ([#23](https://github.com/waht41/rejelly/pull/23))
  - Replace display-text placeholders with a semantic prompt document and persist rich input as a frozen canonical Session V3 record with durable image resources and conservative V1/V2 migration. ([#36](https://github.com/waht41/rejelly/pull/36))
  - Assign stable session-level ordinals to pasted images across turns and resumed sessions. ([#48](https://github.com/waht41/rejelly/pull/48))
  - Anchor automatic compaction to provider-reported prompt usage and restore validated token anchors during resume. ([#62](https://github.com/waht41/rejelly/pull/62))
- ### Skills, memory, MCP, and configuration
  
  - Add layered user and workspace settings with CLI precedence, strict parse failures, and a tracked workspace template. ([#33](https://github.com/waht41/rejelly/pull/33))
  - Add configurable MCP servers with lifecycle modes, progressive tool discovery, policy-gated calls, approvals, auditing, and an interactive manager. ([#40](https://github.com/waht41/rejelly/pull/40))
  - Add proposal-based persistent memory with user and project scopes, confirmation, catalog and detail reads, provenance, and interactive management commands. ([#43](https://github.com/waht41/rejelly/pull/43))
  - Keep memory confirmation previews bounded and scrollable, with explicit saved or rejected outcomes. ([#45](https://github.com/waht41/rejelly/pull/45))
  - Add `--env` selection for switching provider identities, then extend it with isolated named or path-based profiles that do not mix env files. ([#27](https://github.com/waht41/rejelly/pull/27), [#46](https://github.com/waht41/rejelly/pull/46))
  - Add `/skills` list, show, and diagnose workflows, detailed inspection, absolute paths, and folder-opening commands. ([#49](https://github.com/waht41/rejelly/pull/49))
  - Distinguish a home-directory workspace from user configuration while preserving independent project memories and safe legacy migration. ([#57](https://github.com/waht41/rejelly/pull/57))
  - Wrap long memory detail fields into scrollable visual lines instead of truncating them. ([#58](https://github.com/waht41/rejelly/pull/58))
  - Add local Skills with tokenized prompt references, then extend them with process-lifetime user and project roots, portable `.agents/skills` discovery, layered enablement, bounded tools, and explicit interactive selection. ([#34](https://github.com/waht41/rejelly/pull/34), [#66](https://github.com/waht41/rejelly/pull/66))
- ### Terminal and interactive experience
  
  - Improve Markdown rendering with distinct heading levels, correct ordered-list numbering, standards-based mdast/GFM parsing, single-pass inline rendering, and context-preserving emphasis and links. ([#7](https://github.com/waht41/rejelly/pull/7), [#8](https://github.com/waht41/rejelly/pull/8), [#9](https://github.com/waht41/rejelly/pull/9), [#15](https://github.com/waht41/rejelly/pull/15))
  - Keep the prompt caret correctly positioned across soft-wrapped rows. ([#11](https://github.com/waht41/rejelly/pull/11))
  - Show live command output in a shared transient tail window with stable invocation numbering and compact scrollback. ([#12](https://github.com/waht41/rejelly/pull/12))
  - Keep historical tool blocks within terminal width while retaining full output through expansion. ([#13](https://github.com/waht41/rejelly/pull/13))
  - Preserve semantic inline placeholders through prompt display and editing. ([#14](https://github.com/waht41/rejelly/pull/14))
  - Show runtime phase and elapsed turn time in a persistent status line so slow or stalled work remains visible and interruptible. ([#25](https://github.com/waht41/rejelly/pull/25))
  - Commit streamed text before system notices instead of swallowing the assistant's pre-tool tail. ([#28](https://github.com/waht41/rejelly/pull/28))
  - Group parallel tool batches in scrollback with invocation-order-aware headers. ([#29](https://github.com/waht41/rejelly/pull/29))
  - Add language-aware CJK and Latin wrapping while preserving ANSI styles, hyperlinks, punctuation, measurement, and caret offsets. ([#31](https://github.com/waht41/rejelly/pull/31))
  - Add opt-in startup profiling and reduce interactive startup latency through deferred and bundled dependency loading. ([#54](https://github.com/waht41/rejelly/pull/54))
  - Refresh terminal presentation with richer Markdown, lazy syntax highlighting, compact unified diffs, and resumable successful tool observations. ([#56](https://github.com/waht41/rejelly/pull/56))
  - Make Escape dismiss active composer pickers before clearing the draft. ([#69](https://github.com/waht41/rejelly/pull/69))
  - Keep expanded tool transcript selection stable as newer calls complete. ([#71](https://github.com/waht41/rejelly/pull/71))
- ### Workspace and command tools
  
  - Refresh fuzzy-search candidates for each tool invocation and file-picker session. ([#10](https://github.com/waht41/rejelly/pull/10))
  - Return `read_file` content in metadata-rich raw envelopes and preserve canonical file locators across reads, attachments, resume, and compaction. ([#18](https://github.com/waht41/rejelly/pull/18), [#20](https://github.com/waht41/rejelly/pull/20))
  - Harden file and grep intake with unchanged-result deduplication, binary and long-line rejection, and bounded output. ([#32](https://github.com/waht41/rejelly/pull/32))
  - Allow tracked workspace rule files to be read even when `.gitignore` hides them. ([#41](https://github.com/waht41/rejelly/pull/41))
  - Preserve multiline commands, UTF-8 output, and native exit codes through explicit PowerShell execution on Windows. ([#44](https://github.com/waht41/rejelly/pull/44))
  - Allow explicitly requested gitignored paths to be read or modified with bounded discovery and sensitive-path, dependency, and symlink protections. ([#47](https://github.com/waht41/rejelly/pull/47))
  - Add policy-gated access to absolute paths outside the workspace with scoped host confirmations and least-privilege session grants. ([#59](https://github.com/waht41/rejelly/pull/59))
  - Split workspace file access into owner-focused context, scan, controlled I/O, and external-access capabilities. ([#60](https://github.com/waht41/rejelly/pull/60))
  - Complete explicitly named ignored paths in the file picker without exposing workspace-wide ignored matches. ([#61](https://github.com/waht41/rejelly/pull/61))
  - Make `run_command` timeouts and interruptions deterministic, retain captured output, and clean up abort listeners after completion. ([#68](https://github.com/waht41/rejelly/pull/68), [#70](https://github.com/waht41/rejelly/pull/70))

### Patch Changes

- ### Architecture
  
  - Reorganize Evil Jelly around explicit domains, user-facing features, and cohesive CLI capabilities, tighten the dependency graph, and preserve tool-call numbering during resume. ([#35](https://github.com/waht41/rejelly/pull/35))
- Updated dependencies:
  - @rejelly/core@0.2.0
  - @rejelly/adapter-mcp@0.2.0
  - @rejelly/adapter-openai@0.2.0

## 0.1.0

Initial public release.
