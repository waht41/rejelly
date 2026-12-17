---
"@rejelly/evil-jelly": patch
---

### CLI behavior

- Render fenced code blocks in lists, CJK emphasis next to punctuation and numeric ranges such as `16~32` correctly. ([#117](https://github.com/waht41/rejelly/pull/117), [#156](https://github.com/waht41/rejelly/pull/156), [#168](https://github.com/waht41/rejelly/pull/168))
- Fix user-message backgrounds, line wrapping and caret alignment when pasting tabs. ([#144](https://github.com/waht41/rejelly/pull/144), [#145](https://github.com/waht41/rejelly/pull/145))
- Bundle a single production React runtime and prebundle schema parsers to reduce startup overhead and prevent timing-buffer growth. ([#153](https://github.com/waht41/rejelly/pull/153))
- Show width-aware pending input previews instead of silently cropping submissions. ([#154](https://github.com/waht41/rejelly/pull/154))
- Bound transient frames during terminal resizing and keep the composer caret in sync. ([#157](https://github.com/waht41/rejelly/pull/157))
- Keep `/resume` choices visible and aligned with keyboard focus. ([#164](https://github.com/waht41/rejelly/pull/164))
