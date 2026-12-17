---
"@rejelly/evil-jelly": minor
---

### Workspace and command tools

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
