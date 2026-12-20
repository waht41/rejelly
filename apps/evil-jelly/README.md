# Evil Jelly

> A terminal coding-agent CLI built on `@rejelly/core`—and this repository's self-hosting dogfood host.



Evil Jelly is an early prerelease included in the repository-wide prerelease workflow; it can also be built from source or linked locally.

## Quick start

Requires Node.js **18 or later** and pnpm.

```bash
# From the monorepo root: build and link the global `evil` command
pnpm install
pnpm --filter @rejelly/evil-jelly build
cd apps/evil-jelly && pnpm link --global

# Configure the API key, then start an interactive session
evil init
evil

# Or run a one-shot audit from any workspace root (source stays unchanged; audit artifacts are written)
evil audit --family clone
```

`evil init` writes user-level LLM settings. If your package registry publishes `@rejelly/evil-jelly`, you may install that package globally instead of linking the repository build. Source changes to a linked installation require another build. If pnpm reports a missing global bin directory, run `pnpm setup` once.

## What can it do?

### Interactive coding assistant

Run `evil` to chat, inspect and search code, edit files with diff confirmation, execute commands, and verify changes in one unified session.

### Submitted input previews

Ordinary submissions immediately show a presentation-only `Pending input · preparing…` preview while
input preparation and durable recording run. It does not enter history or take ownership of attachments;
failed or withdrawn preparation clears it. Router commands and queued steers keep their existing presentation.

Once prepared, submitted input stays in a bounded preview while it can still be withdrawn, with a
`Pending input` label above the input block. Long text is explicitly folded rather than silently cropped
from the top, with one gray separator and no repeated footer. Preview layout measures only bounded
head/tail windows for very long text and labels the gap `content folded`, rather than measuring the
whole message just to count hidden terminal rows. Smaller messages retain an exact `N rows folded`
label. Blank rows adjacent to the cut are omitted; structured paste blocks retain compact labels.
Attachment counts are shown separately, with failures kept visible.

Folding applies only while input is pending. Once assistant output or tool progress retains the input,
the complete original message, including paste contents, is printed once into the main scrollback.
Resumed history also shows complete inputs. Model input and saved session content are unchanged,
and mid-turn steers retain their existing full-text history presentation.

To read the complete input, open the existing `Ctrl+T` answer browser, select the corresponding
turn with `Left` / `Right`, and press `p` to view its question, including while the turn is running.
The question reader includes submitted text, paste contents, and attachment action/failure labels;
`c` copies the complete text, and `Esc` or `Ctrl+T` returns to the unchanged composer.

The main conversation keeps completed history in native scrollback, but bounds its refreshable
region to the terminal height, including intermediate resize frames. When space is limited,
transient tool/context and streaming content are clipped before the composer or decision controls.
Long drafts use a caret-following viewport; navigation and submission still operate on the complete
draft. These display limits do not truncate saved history, tool records, or model input.

### Reading previous answers

Press `Ctrl+T` or run `/transcript` to open a read-only answer browser. It displays original
Markdown source, not a rendered Markdown document, and draws only the current viewport.

- `Left` / `Right`: previous / next turn; `Up` / `Down`, `PgUp` / `PgDn`, and `Home` / `End`: scroll.
- `Tab`: switch between the answer and the newest-first turn directory; `Enter`: open a directory entry.
- `/`: search question and answer text; `Enter` accepts the query, `Esc` cancels editing it.
- `p`: switch between the answer and the complete original question, each with its own scroll position.
- `c`: copy the complete, unwrapped source of the current answer or question; `Esc` or `Ctrl+T`: close the browser.

The answer view shows at most two lines of question preview, with `p full question` when truncated.
Previews and directory entries fold structured paste blocks into labels and retain file, image, Skill,
MCP, and Memory reference labels without expanding their resolved context. The question view preserves
all submitted text and paste contents. Legacy text is kept verbatim when structured input is unavailable.

The browser starts at the latest ended turn and remembers its reading position when reopened.
Resumed answers remain available beyond the ten turns printed into the main scrollback. Steers and
`/continue` stay attached to their original turn. Running turns do not stream into this reader;
interrupted/error output is labelled partial, and legacy turn status is marked unknown. Uncommitted
stream fragments are not recovered as final answers. New turns do not take over the selected answer.

The answer browser and the `Ctrl+O` / `/expand-tool` tool browser use the terminal's alternate
screen in interactive TTY sessions. Closing a browser restores the primary conversation and its
native scrollback. Browser resize redraws the owned screen from its origin; it does not append
browser frames to conversation history. Debug, screen-reader, and non-interactive output keep the
in-place presentation instead.

Opening a reader keeps the composer draft and attachments mounted but pauses editor input. The
Agent continues running and updating the archives; new primary-screen history is held until the
reader closes, then printed once. Pending approvals take priority and restore the primary screen
before displaying the decision. `/clear` starts a new session and resets the answer archive.

Terminal-native find shortcuts and their searchable buffers depend on the terminal emulator.
They cannot search archive entries that the browser has not painted. Use `/` in the answer browser
to search its complete saved questions and answers; the tool browser does not yet provide archive
search.

### Local Skills

Evil Jelly loads local, filesystem-backed instruction Skills from Evil-specific and portable
`.agents` directories:

```text
~/.evil-jelly/skills/<skill-name>/SKILL.md
~/.agents/skills/<skill-name>/SKILL.md
<workspace>/.evil-jelly/skills/<skill-name>/SKILL.md
<workspace>/.agents/skills/<skill-name>/SKILL.md
```

The user locations supply personal Skills across workspaces; the workspace locations supply project
Skills. `.agents/skills` is compatible with the portable layout used by Codex, while the existing
`.evil-jelly/skills` locations remain supported. Only direct child directories containing `SKILL.md`
are discovered. All roots are optional, and placing a valid Skill in any root enables it by default.
Skills are loaded once when Evil Jelly starts, so restart the process after adding, removing, editing,
enabling, or disabling one.

Create a minimal project Skill at `.evil-jelly/skills/review/SKILL.md`:

```md
---
name: review
description: Review a change for correctness, regressions, and missing tests.
metadata:
  short-description: Review a change
---

Inspect the relevant diff and surrounding code before reaching conclusions.
Prioritize correctness defects and regressions. Cite concrete files and explain impact.
Mention missing tests after the findings. Do not modify files unless the user asks.
```

`description` is required. `name` is optional and defaults to the directory name;
`metadata.short-description` is optional. Names use lowercase ASCII letters, digits, dots,
underscores, and hyphens, must start with a letter or digit, and are qualified by source as
`user:<name>` or `project:<name>`. If both sources contain `review`, use the qualified name to avoid
ambiguity.

At the interactive prompt, type `$` to open the enabled Skill picker. Selecting an entry inserts an
atomic Skill token such as `$review`; the source qualifier is shown only when names collide. It
applies the full Skill instructions to that input. Ordinary text such as `$HOME`, `${HOME}`,
`$env:PATH`, and an unselected `$unknown` stays ordinary text. The model can also inspect the
bounded catalog with `list_skills`, load one
Skill with `read_skill`, and read an inventoried text resource with `read_skill_resource`.

The interactive CLI also provides read-only local commands that do not call the model:

```text
/skills
/skills list
/skills show <name>
/skills doctor
```

`/skills` opens a keyboard-driven browser for the frozen catalog. Enter opens the selected Skill's
detail panel, including its host filesystem locator and inventoried resources; `O` opens that Skill
folder in the host file manager. `/skills list` prints the same catalog as text, while `/skills show`
accepts a plain or source-qualified name and prints one detail directly. `/skills doctor` performs a
fresh effective scan and reports loading warnings, but does not replace the current session snapshot;
restart Evil Jelly to apply Skill changes.

Outside an interactive session, `evil skills`, `evil skills show <name>`, and `evil skills doctor`
provide the corresponding effective catalog, detail, and fresh diagnostics as versioned JSON. These
commands resolve workspace settings but do not require an OpenAI API key or start an Agent session.

#### Optional Skill resources

A Skill may place supporting files under `references/` and `assets/`. These directories are
inventoried recursively with bounded count, depth, and size metadata. Catalog and resource paths
are Skill-relative POSIX paths. Activating a local Skill through `read_skill` or an explicit Skill
token additionally reveals its canonical host filesystem root so the model can resolve bundled
files. The locator is absent from the catalog, startup summaries, and `read_skill_resource` output.
It grants no permission: reading, modifying, or executing a bundled file still uses the ordinary
host tools, approval, filesystem policy, and sandbox path.

`read_skill_resource` reads only bounded UTF-8 text that was present in the startup inventory;
binary assets may be listed but are not returned as text. Directory symlinks/junctions, file links
that escape the Skill, files outside `references/` and `assets/`, and resources added after startup
are not readable through the Skill resource tool. Ordinary host tools may still access a revealed
local Skill directory when their existing policy allows it.

Skills do not have a plugin manifest, installer, marketplace, configurable extra roots, file
watcher, or hot reload. They cannot declare hooks, dependencies, models, effort, or allowed tools,
and they cannot execute scripts automatically. A Skill may recommend using or editing bundled
files, but it is model instruction content—not a capability or permission grant. Any file, shell,
or MCP call it recommends still follows the existing host registration, approval, and policy path.
An edited `SKILL.md` takes effect after restart because the activated instruction body remains a
startup snapshot.

#### Skill loading diagnostics

Loading problems are isolated: one invalid Skill does not prevent healthy siblings or MCP tools
from working. Startup reports bounded diagnostic-code counts without exposing local Skill paths to
the model. Use the code to apply the corresponding repair:

| Diagnostic | Repair |
|------------|--------|
| `skill.source.invalid` | Make the fixed `skills/` root a readable directory, or remove the invalid root. A missing root is valid and stays silent. |
| `skill.source.duplicate` | Stop the user and project roots from resolving to the same canonical directory. |
| `skill.source.limit-exceeded` | Reduce direct Skill children in that source to 128; excess entries are deterministically omitted. |
| `skill.directory.invalid` | Replace the direct child with a real, readable directory; Skill-directory symlinks and junctions are rejected. |
| `skill.file.invalid` | Add a readable, regular, UTF-8 `SKILL.md` file to the Skill directory. |
| `skill.file.too-large` | Reduce `SKILL.md` to at most 128 KiB. |
| `skill.frontmatter.invalid` | Start and close YAML frontmatter with `---`, provide `description`, use a valid lowercase name, and remove custom tags, anchors, aliases, merge keys, or unsupported control characters. |
| `skill.name.duplicate` | Give colliding Skills within the same source distinct directory/frontmatter names; no ordering-based winner is selected. |
| `skill.load.failed` | Check file permissions and filesystem health, then restart Evil Jelly. |
| `skill.resource.escape` | Remove resource-directory links and file links whose real target leaves the Skill directory. |
| `skill.resource.invalid` | Make the resource resolve to a readable regular file under `references/` or `assets/`. |
| `skill.resource.limit-exceeded` | Keep at most 256 resources per Skill and nesting at no more than 8 directory levels; excess inventory is omitted. |

### Agent scratch files

Disposable scripts and intermediate files use a session-specific directory outside the repository:
`<system-temp>/evil-jelly/<workspace-bucket>/sessions/<session-id>/scratch/`. The model receives its
absolute path as `Agent Scratch Dir` in Environment; file tools use that path directly, without
shell-variable expansion. Ordinary file-write and command approvals still apply.

The path stays stable across turns and durable-session resumes. Ephemeral and replay conversations
receive separate random scratch identities. Allocating the path or preparing a model prompt does
not create the directory. `create_file` creates missing parent directories on its first write; shell
commands writing there directly must create the directory as needed. Scratch files are temporary
working material, not durable session attachments or project deliverables. This release does not add automatic expiry
or exit cleanup, and leaves existing `.evil-jelly/tmp` files untouched. Long webpage snapshots use
`webpage/` beside `scratch/` under the same session directory, created only when a snapshot is saved.
Existing project-level snapshots are left untouched.

`run_command` keeps at most 8 MiB of decoded UTF-8 output across stdout and stderr in memory,
retaining the first and last 4 MiB in observed arrival order. Excess middle output is discarded,
while both pipes continue to be drained. After completion (including failure, timeout, or abort),
results exceeding the inline preview are saved under the same session's `commands/` directory;
short, untruncated results create no files. Log names use `<command-prefix>-<16-random-hex-digits>.log`, such as
`pnpm-verify-7a92bc103f64e8d5.log`. The prefix comes from the first 40 command characters after
leading whitespace is removed: runs of non-ASCII-alphanumeric characters become hyphens, and
edge hyphens are removed. An empty prefix falls back to `command`. This is filename sanitization,
not redaction: argument or environment values near the start of a command can appear in filenames.
Saved logs are not necessarily complete: capture loss is irreversible, and pathological lines are
wrapped to support `grep` and ranged `read_file`. Save failures preserve the command outcome and
report that only the preview is available. Tool responses and saved logs use the same XML-like
renderer as `read_file`. Normal results include only `status` and `exit-code`; unsuccessful
results also include `reason`. Inline results are previews by default, with `preview-truncated="true"`
only when shortened and `saved-path` when a snapshot is saved. Saved logs use `content="snapshot"`;
`snapshot-long-lines-wrapped="true"` appears only when saved lines were wrapped.
`capture-truncated="true"` and total, retained, and omitted capture-byte attributes appear only
when capture irreversibly discarded output, independently of preview truncation. Omitted truncation
and wrapping flags mean false; platform and shell are not repeated in result envelopes. Bodies contain untrusted
command output and labeled Evil Jelly truncation markers; host errors use separate `tool_notice`
elements. Attribute values are escaped and closing-tag collisions select a stable alternate tag.
These delimiters indicate provenance, not a security boundary.
This bounds capture storage, not UI/headless live-output queues or total process memory, and adds
no automatic cleanup or durable attachment guarantee.

### Durable sessions

Interactive conversations are saved locally and can be continued with `evil --resume` or the in-session `/resume` command. Sessions are scoped to the active workspace, and the picker shows the most recently updated sessions for that workspace.

New conversations use an append-only JSONL event log. A session file is created only after the first user message is submitted, so opening Evil Jelly to inspect `/status` or exiting immediately does not leave an empty session. Only one process may write a session at a time.

Compaction keeps two views of the conversation:

- The transcript retains the complete user-visible history.
- The active model context uses the latest compacted summary and bounded recent context.

Resuming restores the active context, cumulative usage, and a bounded tail of the transcript without loading the complete UI history into the terminal. Interrupted turns are closed during recovery and are not automatically rerun. In particular, a tool call whose result is unknown is recorded as interrupted rather than executed again.

Pasted images are copied into Evil Jelly's content-addressed blob store when the message is submitted. Session history therefore does not depend on the clipboard's temporary source file. Compaction may omit older images from model context to stay within its token budget, but it does not delete their transcript events or stored blobs.

Legacy `.json` sessions remain visible. The first resume migrates a legacy session to a self-contained V3 `.v3.jsonl` log while leaving the original file unchanged. Migration, corruption, and permission failures stop resume instead of silently falling back to a different copy. History already discarded by legacy compaction cannot be reconstructed.

Session logs are stored under `~/.evil-jelly/sessions/<workspace-bucket>/`; image blobs are stored under `~/.evil-jelly/blobs/`. Evil Jelly does not yet provide session deletion, retention, or blob garbage collection. To remove all locally saved conversations, stop Evil Jelly and delete both directories. Deleting a single session log does not reclaim shared blobs.

### Persistent memory

Persistent Memory is a machine-local, cross-session store for facts and preferences that the user explicitly asks Evil Jelly to remember. It is separate from the current conversation, durable session state, and `@rejelly/core`'s invocation-local `equipMemory`.

Memory has two scopes:

- **Project memory** is the default for a request such as “remember that this repository uses pnpm”.
- **User memory** is shared across workspaces and is used only when the user clearly requests a global preference.

Each entry contains a stable ID, `title`, short self-contained `summary`, and `detail`, plus revision timestamps and provenance. The summary is injected into the model context as a small frozen catalog at session start and after successful compaction. Details and provenance are read progressively with `memory_read` when needed; normal tasks should not call that tool just to list memory. The injected catalog is intentionally frozen within an epoch, so a confirmed edit becomes live immediately but is picked up by the next session or compaction boundary.

Typing `$` in the interactive composer also lists Memory references alongside Skills and MCP servers. A unique Memory title is displayed directly as `$<title>`; `user:` / `project:` is added only when Memory titles collide, and `memory:` is reserved for a collision with another reference kind. The semantic token stores only the stable Memory ID. At submission, Evil Jelly resolves that ID against the live store and freezes its current scope, revision, title, summary, and detail into this user turn; provenance and storage paths are not included. This explicit detail context does not modify the frozen Memory instruction or its prompt-cache prefix, and session resume replays the frozen revision without rereading the store. At most five unique Memories may be selected for one input; a deleted or unavailable selection is frozen as unavailable rather than silently using stale detail.

The Agent has only two Memory tools:

- `memory_read` reads the live catalog or selected details/provenance.
- `memory_edit` proposes one add, update, or delete operation.

Every mutation is shown as an independent confirmation with its exact scope and before/after content. Rejection, cancellation, unavailable confirmation, headless mode, and `--auto-accept` never write memory. Memory is not automatically inferred from ordinary conversation, session summaries, tool output, or code discoveries. Memory tool calls and their results remain visible in the tool transcript.

In an interactive session, use the local commands below; they do not call the model or add messages to conversation history:

```text
/memory
/memory show <id>
/memory edit <id> title <new-title>
/memory delete <id>
```

Bare `/memory` opens the live user/project catalog. Select an entry and press `O` to reveal its concrete scope file in the host file manager (for example, Explorer selects `projects/<project-id>/memory.json`). `/memory show` includes detail and provenance; edit and delete use the same confirmation and compare-and-swap rules as Agent proposals. There is no `/memory list` alias or `/memory add` command. New entries are created by explicitly asking the Agent to remember something.

Memory is stored outside the workspace at:

```text
~/.evil-jelly/memory/
├─ user.json
└─ projects/
   ├─ registry.json
   └─ <project-id>/
      └─ memory.json
```

Project identity is a local UUID registered on this machine. Git helps discover an initial project root and dynamically associate linked worktrees, but Git remotes, branches, `.git` presence, and worktree paths do not directly become the memory identity. Existing registered project boundaries win over later Git topology changes, and worktree aliases are not persisted.

The user home directory is registered as a special `home` project when Evil starts there. It uses the normal project-memory file, never user memory, but matches only the exact home directory. It cannot become an ancestor boundary for repositories below `~`. Legacy registries are migrated in place without moving or rewriting their memory files.

Memory is lower-priority context, not a rule or permission grant. Application safety rules and workspace `AGENTS.override.md` / `AGENTS.md` instructions override it, as does the current explicit user request; project memory is more specific than user memory. Memory files are local machine data and are not included in ordinary workspace file-tool paths. Deleting an entry (or the memory files) does not retroactively remove user messages, tool arguments, or other already-recorded content from session logs or Review traces.

### One-shot audits

Run `evil audit --family <name>` to analyze source and documentation without modifying them. The audit updates only its reports and ledger under `.evil-jelly/audit/`.

| Family | What it checks |
|--------|----------------|
| `clone` | Token-level code-duplication candidates. |
| `complexity` | Functions whose complexity may warrant decomposition. |
| `fragmentation` | Single-consumer micro-clusters that may be over-decomposed. |
| `doc-drift` | Factual drift between documentation and mapped code or artifacts. |
| `doc-sync` | Missing or inconsistent content across paired bilingual documents. |

## Common commands

```bash
evil                                      # Interactive coding session
evil audit --family clone                 # Clone audit; writes report and ledger artifacts
evil audit --family complexity            # Complexity audit; writes report and ledger artifacts
evil audit --family fragmentation         # Fragmentation audit; writes report and ledger artifacts
evil audit --family doc-drift              # Validate docs against code
evil audit --family doc-sync               # Compare bilingual docs
evil audit --family fragmentation --only-actionable
evil --review audit --family doc-drift     # Export a Review trace
evil skills                                # List effective local Skills as JSON
evil skills show project:review            # Show one Skill, including absolute host paths
evil skills doctor                         # Scan Skills and report loader diagnostics

# Interactive recovery command (inside an `evil` session)
/continue                                # Continue the latest failed/interrupted task after checking current state
                                         # Pre-output transient failures retry the same Turn without a new user message
                                         # User aborts are disclosed to the model; provider details are not

# Interactive local memory commands (inside an `evil` session)
/memory
/memory show <id>
/memory edit <id> title <new-title>
/memory delete <id>
```

For repository development without a global link:

```bash
pnpm --filter @rejelly/evil-jelly start
pnpm --filter @rejelly/evil-jelly start -- audit --family clone --workspace ../..
```

## Configuration

`OPENAI_API_KEY` is the only required setting. The recommended setup is `evil init`; you can also provide it through the shell or `.evil-jelly/.env`. Defaults use the OpenAI-compatible endpoint and `gpt-5.6-luna`.

Without `--env`, environment configuration is resolved in this order: **CLI arguments > shell environment > workspace `.evil-jelly/.env` > `~/.evil-jelly/.env`**. With `--env <profile>`, optional values resolve as **CLI arguments > profile > shell environment > built-in defaults**; workspace and global env files do not fill missing profile values. `OPENAI_API_KEY` is stricter: it must come from the selected profile or an explicit `--api-key`, never from the shell. Non-secret settings use a separate cascade: **CLI arguments > workspace `.evil-jelly/settings.jsonc` > user `~/.evil-jelly/settings.jsonc` > built-in defaults**. Documentation mappings live in `.evil-jelly/doc-map.jsonc`; secrets belong in `.evil-jelly/.env`.

<details>
<summary><strong>Complete environment variables</strong></summary>

### Loading and scope

A regular `.env` at the workspace root is not loaded: it belongs to the application being developed, not to Evil Jelly. When `OPENAI_BASE_URL` or `OPENAI_PROVIDER` comes from a workspace file but `OPENAI_API_KEY` comes from the shell or global file, startup warns that the repository is redirecting a key it does not own. Keep the key and endpoint in the same layer.

`--env <name|path>` selects one explicit file (`evil --env luna` reads `~/.evil-jelly/luna.env`; `evil --env ./ops/staging.env` reads that path). Named profiles sit beside the default `~/.evil-jelly/.env`, which is used only when none is named. A profile groups an endpoint identity: key, model, base URL, proxy, and web-search variables can switch together. Two rules follow:

- Profile values override the same variables from the shell; only `--api-key` overrides the profile. Optional values omitted by the profile can come from the shell, then use built-in defaults.
- Workspace `.evil-jelly/.env` and global `~/.evil-jelly/.env` are not read when a profile is selected, so two env files are never mixed. Ordinary process variables remain available to the OS, child processes, and external integrations.

Every profile must set `OPENAI_API_KEY`, unless the invocation supplies `--api-key`. Startup aborts otherwise instead of borrowing a key from another identity. `evil init --env <name>` creates and updates these files.

When `evil init` finds an existing key, press Enter to retain it. In a TTY it also asks for an optional Base URL and model. For non-interactive endpoint/model setup when the key is already saved (otherwise also pass `--api-key <key>`):

```bash
evil init --base-url https://api.openai.com/v1 --model gpt-5.6-luna --protocol responses
```

All variables except `OPENAI_API_KEY` are optional. Application-level LLM variables are registered in `ENV_VARS` in `src/shared/config.ts`.

#### LLM API

| Variable | Description |
|----------|-------------|
| `OPENAI_API_KEY` | **Required**. OpenAI-compatible API key. |
| `OPENAI_MODEL_ID` | Defaults to `gpt-5.6-luna`. |
| `OPENAI_BASE_URL` | Defaults to `https://api.openai.com/v1`. |
| `OPENAI_PROVIDER` | Defaults to `openai`; DeepSeek-shaped configurations automatically use JSON mode. |
| `OPENAI_API_PROTOCOL` | `chat_completions` (default) or `responses`. Evil never guesses from the model id and never retries through the other protocol. Responses uses stateless local replay with `store: false`. |
| `OPENAI_REQUEST_COMPRESSION` | `auto` (default), `off`, or `zstd`. Auto honors successful responses' `Accept-Encoding`. Without a cached decision, the first model JSON POST ≥32 KiB goes out immediately as plain JSON and starts one shared background Zstd probe with a random model ID and synthetic input (3 s timeout). Requests continue uncompressed until a response advertises support or a validation error echoes the decoded ID. Probes may consume quota or incur charges on gateways that substitute a default model. Use `off` to avoid probes and compression. Decisions last for the process lifetime per origin and path. Only transient probe failures (network, timeout, 408, 429, 5xx) allow another probe on a large request after 10 minutes. A real compressed POST returning 415 disables auto compression for that endpoint until restart, without replay. Only requests ≥32 KiB that shrink are compressed. Older Node without native Zstd uses plain JSON in auto; explicit `zstd` requires native support and skips negotiation. |
| `OPENAI_REASONING_EFFORT` | Thinking budget. Chat sends `reasoning_effort` (and the DeepSeek `thinking` switch); Responses sends `reasoning: { effort }`. The value is forwarded verbatim using the selected provider's vocabulary. Unset sends nothing and keeps the provider default. |
| `OPENAI_RETRY_MAX_ATTEMPTS` | Maximum model-call attempts (positive integer). Defaults to `3`. Evil owns these attempts, honors `Retry-After`, and otherwise uses exponential backoff with up to 25% positive jitter; nested OpenAI SDK retries are disabled. |
| `OPENAI_CONTEXT_WINDOW` | Actual model context window in tokens (positive integer). `/status` shows the remainder, and compaction uses this as its trimming limit; otherwise `200000` is used. |
| `OPENAI_AUTO_COMPACT_TOKENS` | Compaction threshold in tokens (positive integer); takes precedence over `OPENAI_AUTO_COMPACT_RATIO` and can force early compaction in tests. |
| `OPENAI_AUTO_COMPACT_RATIO` | Compaction threshold as an exclusive fraction between 0 and 1. Defaults to `0.75`. |
| `REJELLY_REVIEW_ENDPOINT` | Review reporting endpoint. Defaults to `http://localhost:5789/api/v1/traces`. |
| `REJELLY_ENABLE_REVIEW` | Setting this to `true` is equivalent to `--review`. |

#### LLM API proxy

| Variable | Description |
|----------|-------------|
| `USE_PROXY` | Set to `true` or `1` to enable a global HTTP proxy for LLM API calls. |
| `HTTPS_PROXY` | Highest-priority proxy URL when `USE_PROXY` is enabled. |
| `HTTP_PROXY` | Proxy URL used when `USE_PROXY` is enabled and `HTTPS_PROXY` is unset. |
| `PROXY_URL` | Used when `USE_PROXY` is enabled and neither `HTTPS_PROXY` nor `HTTP_PROXY` is set. Defaults to `http://127.0.0.1:7890`. |

#### Web search

Web search uses the configured LLM endpoint's server-side `web_search` tool. OpenAI-compatible Responses is the default protocol: the tool returns its grounded summary plus cited and consulted sources. If an endpoint rejects the optional complete-sources expansion, Evil Jelly retries without it and remembers that capability for the rest of the process; cited sources remain available. Successful searches add provider-reported input, output, cache, and reasoning tokens to the session budget; a provider-reported total cost is recorded once for the whole tool operation and is never estimated locally. The former Anthropic-compatible Messages path remains available with `WEB_SEARCH_LLM_PROTOCOL=anthropic`. `read_webpage` is always loaded for direct URLs, while `web_search` is loaded only when `WEB_SEARCH_PROVIDER=llm`. Search and page fetching share `WEB_PROXY_URL`, then inherit the Chat proxy by default. Search- and page-specific proxy URLs are optional overrides for deployments that need different egress identities. Each web proxy variable is tri-state: unset inherits, `direct` forces a direct connection, and any other value selects that proxy URL.

| Variable | Description |
|----------|-------------|
| `WEB_PROXY_URL` | Common proxy override for both search API calls and page fetching; supports `direct`. |
| `WEB_READ_PROXY_URL` | Page-fetching override; inherits `WEB_PROXY_URL` when unset and supports `direct`. |
| `WEB_USER_AGENT` | Identifiable user agent for page fetching. Defaults to `rejelly-web-reader/0.1` with the project URL. |
| `WEB_TIMEOUT_MS` | Per-request timeout in milliseconds (positive integer). Defaults to `15000`. |
| `WEB_MAX_FETCH_BYTES` | Maximum bytes fetched per document (positive integer). Defaults to `2000000`. |
| `WEB_SEARCH_PROVIDER` | Set to `llm` to enable `web_search`; `read_webpage` is always available. |
| `WEB_SEARCH_LLM_PROTOCOL` | `responses` (default) or `anthropic`. An explicit base containing `/anthropic` selects the legacy protocol when this is unset. |
| `WEB_SEARCH_LLM_BASE_URL` | Search API root; defaults to `OPENAI_BASE_URL` for Responses, or `origin(OPENAI_BASE_URL) + /anthropic` for Anthropic Messages. |
| `WEB_SEARCH_LLM_API_KEY` | Search endpoint key; falls back to `OPENAI_API_KEY`. |
| `WEB_SEARCH_LLM_MODEL` | Search model; falls back to `OPENAI_MODEL_ID`. |
| `WEB_SEARCH_LLM_PROXY_URL` | Search API override; inherits `WEB_PROXY_URL` when unset and supports `direct`. |

Evil Jelly also follows OS shell conventions: `EDITOR` / `VISUAL` select the prompt editor (Windows `notepad`, POSIX `vi` by default), while `ComSpec` / `SHELL` select the command shell (`cmd.exe` / `/bin/sh` by default).

`run_command` is intentionally non-interactive: child stdin is closed, so commands that require a prompt receive EOF instead of silently waiting on an unwritable input pipe. Evil Jelly waits for ordinary commands to finish without model polling. The hard timeout defaults to three minutes and may be set per call with `timeoutMs`, up to 30 minutes. A timed-out command has its process tree terminated and returns `status=timed_out`; `/stop` and Esc terminate it as `status=aborted`. PTY and background-session execution are not supported yet.

</details>

<details>
<summary><strong>All CLI options</strong></summary>

### Running from source

From the monorepo root:

```bash
pnpm --filter @rejelly/evil-jelly start
```

From `apps/evil-jelly`:

```bash
pnpm start          # Normal run
pnpm dev            # Start with --review --devtool
pnpm typecheck      # TypeScript checking
```

`pnpm --filter` changes the process cwd to `apps/evil-jelly`. For a workflow targeting the repository root, pass `--workspace ../..`. The global `evil` command uses the directory from which it is invoked and does not have this issue.

### Options and subcommands

- `--api-key <key>`: override `OPENAI_API_KEY` for this invocation. Prefer `evil init` for persistent setup and avoid exposing keys in shell history.
- `--env <name|path>`: select an explicit env profile above the shell. A bare name resolves to `~/.evil-jelly/<name>.env`, beside the default `.env`; anything containing a separator or ending in `.env` is a path.
- `--review`: enable Review trace export, optionally with `REJELLY_REVIEW_ENDPOINT`.
- `--profile <selector>`: enable comma-separated diagnostic views. Startup selectors are `startup`, `startup:bootstrap`, `startup:imports`, and `startup:ink`. Interactive `composer` profiling shows a throttled summary for the current Left Arrow input burst below the prompt, separates the initial key-repeat delay from steady-state gaps, retains the last completed burst while freezing its displayed idle age after ten seconds, and emits a machine-readable report after Ink exits; Audit and headless runs reject it.
- `--devtool`: compatibility shortcut that adds the dynamic `evil.devtool` server to the interactive coding run. It uses the same MCP runtime and gateway as configured servers; Audit and headless runs reject it.
- `--doc-map <path>`: workspace-relative doc-map for doc-drift validation. Defaults to `.evil-jelly/doc-map.jsonc`.
- `--workspace <dir>`: workspace root for `.evil-jelly/` configuration, audit output, session identity, and relative Agent tool paths. Defaults to the current working directory; relative paths are resolved from the process startup directory. File tools can use outside paths when the filesystem access policy grants or approves them.
- `--session-store <dir>`: portable Session store root containing `sessions/` and `blobs/`. Interactive runs and `evil inspect` default to `~/.evil-jelly`; passing it to `--headless` enables durable recording for that one-shot run.
- **`inspect --file <path>`**: inspect a Session V2/V3 JSONL file directly in read-only mode without requiring its recorded workspace to be active. It cannot be combined with a positional Session id or `--all-workspaces`.
- `--snapshot <traceId>`: restore a snapshot from a Review trace before entering the session. Mutually exclusive with `--mock`, `--resume`, and `--headless`.
- `--mock <traceId>`: replay an interactive session from a Review trace's model output and snapshot cache. Mutually exclusive with `--snapshot`, `--resume`, and `--headless`.
- `--mock-inputs`: with `--mock`, enqueue user inputs from the current conversation agent's `props.message` (a user message with string or text-only content parts). Requires `--mock` and cannot be combined with `--input`. Legacy `props.userInput` and image inputs are not supported; unsupported input formats fail explicitly. Traces without user inputs fall back to manual input.
- `--headless`: run UnifiedAgent once without Ink. Requires `--input` and cannot be combined with `--resume`, `--snapshot`, or `--mock`.
- `--auto-accept`: accept tool confirmations in headless test/evaluation runs. Requires `--headless`.
- `--result-json <path>`: write a versioned machine-readable headless run summary with Session, model, token, tool, output, and error facts. Requires `--headless` and `--session-store`.
- `--resume [sessionId]`: resume a saved local session by id, or omit the id to choose from this workspace's sessions. Cannot be combined with `--snapshot`, `--mock`, or `--headless`.
- `--input <text>`: supply the first user input without prompting; required by `--headless`.
- **`init --base-url <url>`**: save `OPENAI_BASE_URL` alongside the API key in `~/.evil-jelly/.env`.
- **`init --model <id>`**: save `OPENAI_MODEL_ID` alongside the API key.
- **`init --protocol <protocol>`**: save `OPENAI_API_PROTOCOL` (`chat_completions` or `responses`).
- **`init --env <name>`**: write `~/.evil-jelly/<name>.env` instead of the global `.env`.
- **`audit --family <name>`**: run one audit family without Ink and exit. Audits do not modify the inspected source, but they update report and ledger artifacts under `.evil-jelly/audit/`. Required family values: `clone`, `complexity`, `fragmentation`, `doc-drift`, or `doc-sync`.
- **`audit --only-actionable`**: render only actionable findings; statistics still cover the complete run.
- **`audit --max-seeds <n>`**: set a positive limit on new or changed seeds evaluated in this run.
- **`audit --ledger-gc-days <n>`**: prune same-family ledger entries not seen for this positive number of days.
- **`audit --no-ledger-gc`**: disable stale ledger pruning for this run; pruning is enabled by default.
- **`audit --family doc-drift --doc <file>`**: validate one document by basename or workspace-relative path. The partial run does not mark other documents' historical entries as resolved.
- **`audit --family doc-drift --doc <file> --code <path>`**: repeatable; synthesize an in-memory doc-map entry for a trial run. Temporary paths enter the surface hash, so different final map paths trigger reevaluation.

Without a one-shot subcommand, Evil Jelly enters the Ink interface. Enter `exit` to end the session.

### Review and devtool MCP

`pnpm dev` starts with `--review --devtool`, which is useful for dogfooding this repository. Start the devtool server separately:

```powershell
pnpm --filter @rejelly/devtool dev
evil --review --devtool
```

The MCP endpoint is derived from the origin of `REJELLY_REVIEW_ENDPOINT` and defaults to `http://localhost:5789/mcp`. `--devtool` is mapped once to the ordinary dynamic MCP server contract; it has no separate provider or lifecycle. Tools use their own JSON schemas; trace tools generally accept `traceId` and otherwise query the latest trace in the devtool database.

</details>

<details>
<summary><strong>Configuration files: settings.jsonc and doc-map</strong></summary>

### Configuration boundaries

Evil Jelly's persistent configuration files live under `.evil-jelly/` directories. Shell environment variables and CLI arguments provide additional runtime override layers:

- `~/.evil-jelly/settings.jsonc` contains personal, non-secret defaults across workspaces.
- `.evil-jelly/settings.jsonc` contains local workspace overrides and is ignored by Git.
- `.evil-jelly/settings.example.jsonc` documents workspace settings and may be committed.
- `.evil-jelly/doc-map.jsonc` registers documentation sync pairs and doc-to-code mappings and may be committed.
- `.evil-jelly/.env` contains secrets and machine-specific endpoints and should be gitignored.
- CLI arguments apply one-off overrides.

### User and workspace settings

`~/.evil-jelly/settings.jsonc` supplies user defaults; the ignored `.evil-jelly/settings.jsonc` at the Agent workspace root overrides individual fields for that local checkout. Both files use the same strict schema. Every field is optional, so either file may be absent; a malformed file fails loudly. Copy `.evil-jelly/settings.example.jsonc` when a workspace-local override is needed. `getSettings()` in `src/shared/configuration/settings.ts` resolves each field explicitly, and `initSettings` injects CLI overrides at the composition root.

When the workspace is the user home directory (or its `.evil-jelly` path aliases the global directory), that physical directory is loaded only as user configuration. Project settings, project Skills, project env, and project MCP mutations are unavailable for that run; select another workspace to create project-scoped configuration. Home project memory remains available through its separate UUID-backed memory store.

```jsonc
{
  // Per-seed evaluator concurrency for evil audit (default: 12)
  "audit": {
    "concurrency": 12,
    // Maximum new or changed seeds evaluated per family (default: 24)
    "maxSeeds": 24,
    // Prune same-family ledger entries not seen for this many days (default: 30)
    "ledgerGcDays": 30,
  },
  // Local Skills are enabled by default
  "skills": {
    "enabled": true,
    // Keys must be qualified as user:<name> or project:<name>
    "overrides": {
      "user:review": { "enabled": false },
      "project:release": { "enabled": true },
    },
  },
  "mcp": {
    "servers": {
      "typescript": {
        "transport": {
          "type": "stdio",
          "command": "npx",
          "args": ["-y", "ts-language-mcp", "."]
        },
        "use": {
          "chat": { "exposure": "explicit", "required": false },
          "audit": {
            "exposure": "always",
            "allow": [
              "get_definition",
              "get_references",
              "get_diagnostics",
              "get_all_diagnostics"
            ]
          }
        }
      }
    }
  }
}
```

Workspace Skill settings replace matching user defaults. The master switch disables every Skill;
an individual `true` cannot bypass it. Disabled Skills do not enter the model catalog or resource
repository. Resolved settings are cached in the process, but each consumer defines its refresh
behavior: interactive Skill availability is snapshotted at startup, so Skill setting changes take
effect after the next Evil Jelly start, while `/mcp reload` invalidates the settings cache and
reapplies MCP definitions during the current session. A `project:<name>` override in user settings
applies to every workspace with that qualified name; put it in workspace settings to affect only
the current checkout. This configuration controls availability only and grants no tool permission.

At the interactive prompt, type `$` to open the enabled Skill picker. Selecting an entry inserts an
atomic Skill token such as `$review`; the source qualifier is shown only when names collide. It
applies that Skill to the current input only. The host carries the selection as structured input
and injects its instructions; ordinary dollar-prefixed text such as `$HOME` or an unselected
`$unknown` remains plain text.

### MCP settings and commands

MCP definitions use whole-server replacement across `user < workspace < dynamic` layers; fields
from two scopes are never deep-merged. Keep secrets in environment variables and reference them
with `{ "fromEnv": "NAME" }`. Workspace definitions require approval of their exact non-secret
configuration fingerprint before they connect. A changed definition invalidates the old grant.

`use.chat.exposure` accepts `off`, `explicit`, or `always`. Every enabled chat server except `off`
is advertised to the Agent by name and can be progressively inspected through `mcp_reference`.
`explicit` still requires a turn/session selection before `mcp_call`; `always` is callable in every
chat turn. Audit is independent and considers only servers with `use.audit.exposure: "always"`;
its `allow` list is mandatory for native tools to be routable. `required: true` blocks only the
corresponding consumer while that server is unavailable.

`mcp_reference` accepts `*` as a bounded visible-tool listing. When a configured server is not
ready, its result reports `unavailableServers` with an `untrusted`, `pending`, `failed`, or
`disabled` status and a `suggestedAction`; these states are not search misses.

For `request_access` or a relevant non-callable match, the Agent uses the fixed `mcp_request`
gateway. The CLI offers server access for this Session or permanently for this workspace. A
Session grant updates the Session V3 selection event; a permanent grant is stored with the exact
host-owned configuration fingerprint. Native `mcp_call` approval is separate and offers once,
this Session, or permanently for this tool in this workspace. Permanent tool grants also bind the
native tool's schema fingerprint, so configuration or schema drift automatically requires a new
decision. The next model dispatch can reference the fresh catalog without requiring a manual
`/mcp use`.

```bash
evil mcp list
evil mcp list --scope user
evil mcp get typescript --scope effective
evil mcp add typescript --scope project -- npx -y ts-language-mcp .
evil mcp disable typescript --scope project
evil mcp enable typescript --scope project
evil mcp remove typescript --scope project
```

Mutations require an explicit `user` or `project` scope and update only that file. During an
interactive session, `/mcp` shows source, exposure, selection, connection, tool count and
fingerprint; `/mcp use <id>`, `/mcp unuse <id>`, and `/mcp reload [id]` manage the live session.
`/mcp permissions` lists permanent workspace grants, while `/mcp revoke <id>` clears permanent
server and tool grants and `/mcp revoke <id>/<tool>` clears one permanent tool grant.
Type `$` and select an MCP server to insert a structured `$mcp:<id>` turn token. Chat models always
see only the stable `mcp_reference`, `mcp_request`, and `mcp_call` gateways; native schemas are
referenced through conversation history and validated again immediately before the native call.
Audit remains non-interactive and exposes only `mcp_reference` and `mcp_call` when configured; it
does not prompt for or write chat grants. Non-interactive hosts likewise never promote a decision
to a permanent grant implicitly.

A stdio `mcp add` requires the explicit `--` separator before its executable. PowerShell's pnpm
shim consumes a bare separator, so quote that token there: `evil mcp add typescript --scope project
'--' npx -y ts-language-mcp .`. Use `--server-cwd <path>` before the separator to set the MCP
subprocess working directory; it defaults to the workspace root.
The default startup timeout is 30 seconds and can be overridden per server with
`startupTimeoutMs`; stdio server diagnostics are captured for status errors rather than written
directly into the interactive terminal.

Documentation-domain configuration does not belong in settings. It uses the fixed `.evil-jelly/doc-map.jsonc` path unless a one-off `--doc-map` override is supplied.

### doc-map format

JSONC comments and trailing commas are supported. `sync.pairs` supplies symmetrical glob pairs to doc-sync. By convention Chinese is on the left, and the evaluator uses that side as its review spine. `docs` supplies file-level code/artifact mappings to doc-drift. Section-to-symbol matching is derived deterministically for each audit run rather than maintained manually; the ledger stores candidate identities and verdicts so unchanged non-actionable findings can be suppressed.

```jsonc
{
  "version": 1, // Fixed at 1
  "sync": {
    "pairs": [
      ["docs/zh/**/*.md", "docs/en/**/*.md"],
      ["examples/**/README.zh-CN.md", "examples/**/README.md"]
    ]
  },
  "docs": {
    // Workspace-relative paths or globs; a key without / is a root-level literal path
    "docs/zh/api/*.md": { "paths": ["packages/core/src/core"] },
    "docs/zh/api/index.md": {
      "paths": ["packages/core/src"],
      "note": "For this overview page, check only factual API claims."
    },
    "packages/jelly-lint/README.md": {
      "artifacts": ["packages/jelly-lint/jellylint.schema.json"]
    },
    "docs/zh/api/legacy.md": { "skip": "Deprecated; explanation for skipping." }
  }
}
```

Another valid mapping:

```jsonc
{
  "version": 1,
  "docs": {
    "packages/*/README.md": { "paths": ["$dir/src"] },
    "apps/evil-jelly/README.md": {
      "paths": ["apps/evil-jelly/src"],
      "sectionDepth": 3,
      "note": "Treat the current implementation under src as authoritative for the CLI documentation."
    }
  }
}
```

Use globs for batches and explicit entries for exceptions requiring `note`, `skip`, `artifacts`, or a different `sectionDepth`. Explicit paths override glob matches regardless of order; among globs, the later entry wins.

| Field | Description |
|-------|-------------|
| `paths` | Workspace-relative prefixes whose exported TypeScript surfaces (signatures + JSDoc) become comparison material. |
| `artifacts` | Files embedded verbatim in the evaluator prompt, such as JSON schemas or `.d.ts` mirrors; useful for non-TypeScript implementations. |
| `sectionDepth` | Split the document at headings through H2 (`2`, the default) or H3 (`3`). Deeper headings remain inside their parent section. |
| `skip` | Excludes the document and records the reason. |
| `note` | Adds evaluator guidance, such as allowing an overview to omit details. |

Missing maps do not affect code families. `doc-drift` reports the expected path clearly, while `--doc <file> --code <path>` can run without loading a map. When map-based mode is used, an existing but malformed map fails loudly. See the repository-root `.evil-jelly/doc-map.jsonc` for another reference.

</details>

<details>
<summary><strong>Documentation validation: doc-drift and doc-sync</strong></summary>

### Shared audit workflow

Audits do not modify the inspected source or documentation. A detector produces candidates, a per-seed evaluator determines whether they are actionable, and each settled evaluation incrementally updates `.evil-jelly/audit/audit-<timestamp>.md` and `.evil-jelly/audit/ledger.json`; the final fan-in marks the report complete and performs resolved-entry bookkeeping. Selecting one family isolates new detector results from other families' historical noise.

### doc-drift: documentation versus implementation

`evil audit --family doc-drift`:

1. Deterministically splits mapped documents at headings through each mapping's `sectionDepth` (`2` by default, optionally `3`), extracts exported TypeScript surfaces (signatures + JSDoc) and verbatim artifacts, and matches symbols with zero LLM calls.
2. Uses a per-seed evaluator to identify factual drift: `signature-drift`, `default-drift`, `missing-symbol`, `behavior-drift`, or `stale-example`.
3. Treats deliberate simplification or omission (`simplification`) as non-actionable, suppressing it until the document section or mapped surface changes.

```bash
evil --review audit --family doc-drift
evil --review audit --family doc-drift --doc equip.md
evil --review audit --family doc-drift --doc README.md --code apps/evil-jelly/src
evil --review audit --family doc-drift --only-actionable

# Without a global link
pnpm --filter @rejelly/evil-jelly start --review audit --family doc-drift --workspace ../..
```

### doc-sync: bilingual document consistency

The read-only `features/audit/families/docSync.ts` replaced the retired interactive `BiSyncDocsAgent`. There are no shadow copies, direction decisions, or per-file write confirmations.

1. **Deterministic phase, zero LLM calls:** expand both globs in every `sync.pairs` entry and deduplicate the bidirectional union. A file missing on one side produces a high-severity `missing-file` verdict immediately.
2. **Per-seed evaluation:** compare both documents using the left side as the review spine. The prompt embeds up to 400 lines per side; for longer documents the evaluator must read the truncated tail with read-only workspace tools before grading it. Each section is classified as `ok`, `inconsistent`, `left-only`, or `right-only`; the model handles cross-language section alignment.
3. **Fan-in:** share the audit ledger with other families, using both paths as the `fingerprint` and both full texts as the `contentHash`. Reevaluate only when either side changes; suppress non-actionable verdicts according to ledger rules.

The audit never changes source or documentation files; it only updates its report and ledger under `.evil-jelly/audit/`. A downstream agent must add translations or resolve which side is authoritative, consulting source code when necessary.

```bash
evil audit --family doc-sync
evil audit --family doc-sync --only-actionable
```

Each `sync.pairs` value is a `[leftGlob, rightGlob]` pair whose `*` / `**` wildcard shape must match. By convention, Chinese is on the left.

</details>

<details>
<summary><strong>Code architecture and Host protocol</strong></summary>

### Product role and interaction model

Evil Jelly runs `@rejelly/core` in real CLI sessions to validate the same Host protocol, toolchain, and optional Review path used by other hosts. It is both a terminal example application and a reference for future Electron or HTTP integrations. Workspace capabilities such as file access, search, unified-diff writes, and command execution live under `src/domains/workspace/`; other domain capabilities include MCP, Memory, Skills, sessions, and web access.

Ink renders completed turns once in `<Static>` history and keeps the current input, streaming output, tool status, and interactive decisions in a transient bottom area. The React tree normally remains mounted for the interactive session; it is temporarily unmounted while an external editor owns the TTY, remounted afterward, and unmounted during disposal. Ordinary submissions get a transient preparation acknowledgement immediately; `logUserMessage` publishes the input only after preparation and durable recording succeed. A proposed write diff is committed to `<Static>` history before confirmation; after application, the applied diff is also attached to the completed tool-observation block and remains visible in conversation history.

### Source organization

Source is organized primarily by ownership and change reason rather than by a universal technical-layer stack.

| Area | Directory | Responsibility |
|------|-----------|----------------|
| **shared** | `shared/` | Foundation utilities, configuration, filesystem policy, model/prompt types, session ports, and the host capability contracts. |
| **domains** | `domains/` | Cohesive capabilities owned by MCP, Memory, sessions, Skills, web access, and workspace operations. Workspace read/write/search/execute tools live under `domains/workspace/`. |
| **features** | `features/` | Cross-domain product flows: unified coding conversations, their context-management policy, one-shot audits, and replay/snapshot support. |
| **cli** | `cli/` | Process entry and argument dispatch, runtime composition, Ink presentation, interactive decisions, and headless/background host adapters. |

`cli/unified-conversation/` owns the interactive run and session lifecycle. Its `MainCliAgent` routes local slash commands such as `/skills`, `/memory`, `/mcp`, `/resume`, and `/status` without a model call; ordinary messages are forwarded to `UnifiedAgent` in `features/unified/`. One-shot audits bypass the interactive conversation and invoke `AuditAgent` from the `evil audit` entry flow.

Workspace writes are implemented by the workspace domain and cross the host's `confirmTool` boundary when confirmation is required. The CLI supplies either an Ink-backed interactive binding or a restricted background/headless binding; verification remains an explicit Agent-selected command rather than an automatic post-write pipeline.

### External directory permissions

File tools offer **Allow once**, **Allow for this session**, and **Always allow for this project**
when accessing an external directory. Read access includes file reads, images, directory listing,
and search. Read/write access additionally skips subsequent create/edit/file-delete reviews within
that directory. Recursive directory deletion always requires a separate review, even in Auto mode.
Mixed batches still review workspace writes in Normal mode unless the workspace write policy also
allows them. Every external target must be covered; granting one directory never approves an
uncovered target in the same batch. Applied diffs and approval reasons remain in tool observations.

When the directory is below a Git worktree root, **Allow this repository for this session** (`g`)
uses the displayed nearest worktree root for the requested access level. `s` and `A` still apply only
to the displayed directory. If both roots coincide, use `s`; no duplicate option is shown.

Session directory grants live only in the active session's memory. `/clear`, switching sessions,
and restarting (including `--resume`) do not restore them. Session history is audit material, not a
source of filesystem authority. Allow once never creates a directory grant, so a write may also
require its actual diff review.

Project-always grants are stored only in **user** `~/.evil-jelly/settings.jsonc`:

```jsonc
{
  "permissions": {
    "projects": {
      "E:/project/git/rejelly": {
        "filesystem": {
          "allow": [
            { "directory": "E:/project/git/shared-docs", "access": "read" },
            { "directory": "E:/project/git/another-project", "access": "read-write" }
          ]
        }
      }
    }
  }
}
```

Project keys match exact canonical workspace roots, not ancestor projects. Both project keys and
external directories must be absolute paths, without environment-variable or glob expansion. Grants
include descendants but never extend through links/junctions outside the granted real directory.
Host-created grants save real absolute paths. Workspace settings cannot grant or override these
permissions. To revoke or narrow an always grant, edit the user allow list and restart Evil Jelly;
host-created grants take effect immediately. JSONC updates preserve unrelated settings and comments.

Creating, editing, or deleting user `~/.evil-jelly/settings.jsonc` requires a separate diff review
with **Allow once** or **Deny**. Auto mode, session-wide write acceptance, and directory grants cannot
skip this review, including in a mixed batch. No additional directory grant is requested; this
approval covers only the proposed changes. Background/headless hosts reject these mutations because
interactive confirmation is unavailable. Choosing Always in a directory prompt still saves that
specific grant through the host-owned settings interface without a second prompt.

Sensitive files, `.git`/`node_modules` writes, and writes/removal affecting other user-global Evil
Jelly state remain protected regardless of grants. File permissions do not grant shell or MCP
authority and are not an operating-system sandbox for arbitrary shell commands.

### CLI and host responsibilities

| Path | Responsibility |
|------|----------------|
| `cli/index.ts` | Bootstrap process-wide configuration and dispatch the selected user-facing run mode. |
| `cli/entry/` | Parse commands and compose audit, init, MCP, Skill, interactive, and headless execution flows. |
| `cli/bindings/` | Adapt the shared `EvilJellyBindings` contract to Ink or non-interactive execution. |
| `cli/interactive-shell/` | Mount `Dashboard`, own the process-level Ink lifecycle, and coordinate local commands and submissions. |
| `cli/conversation-display/` | Project conversation events into static history, assistant stream, runtime status, live tool tails, and tool transcripts. |
| `cli/message-composer/` | Own the editable draft and materialize text, document, image, Skill, MCP, and Memory input. |
| `cli/operator-decision/` and `cli/tool-approval/` | Render and arbitrate choices, text decisions, and confirmation policies. |
| `cli/unified-conversation/` | Route local commands and ordinary inputs for an interactive conversation. |
| `cli/runtime/runWithReview.ts` | Wrap a run with the optional Review exporter lifecycle. |
| `shared/host/` | Define the UI-independent input, presentation, mode, and confirmation capability contracts composed as `EvilJellyBindings`. |

### Host protocol

`EvilJellyBindings` composes independent input, presentation, mode, and confirmation capabilities. Important members include:

| Member | Meaning |
|--------|---------|
| `getInput` | Return a structured `PromptInput`, which may contain text, a document, images, and explicit Skill, MCP, or Memory references. |
| `printOut` | Stream current assistant output to the transient presentation surface. |
| `logUserMessage` / `logAssistantMessage` / `logSystemEvent` | Append durable user-visible history events. |
| `logToolStart?` / `appendToolOutput?` / `logToolBlock` | Present live tool activity and record completed tool observations, including applied write diffs. |
| `onPhaseUpdate?` / `onDetailUpdate?` / `onTurnStart?` | Update transient runtime status and timing. |
| `confirmTool` | Decide filesystem writes, outside-workspace access, shell commands, MCP access, or MCP calls. Results can accept, reject, request a retry with feedback, or return edited content where supported. |
| `requestMemoryConfirmation?` | Independently confirm persistent-memory mutations; auto/headless policy must not accept them implicitly. |
| `requestChoice` | Request a generic action choice with an optional diff, Markdown, or scrollable-text view. |
| `requestMcpManager?` / `requestMemoryManager?` / `requestSkillManager?` | Open optional host-owned interactive managers. |
| `getAgentMode?` | Expose the current host-owned `normal` or `auto` interaction mode. |

</details>
