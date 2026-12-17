---
"@rejelly/evil-jelly": minor
---

### Terminal and interactive experience

- Profile keyboard input, React commits and Ink frame timing separately, and raise the frame-rate limit to 60 FPS. ([#113](https://github.com/waht41/rejelly/pull/113))
- Browse and search past answers with Ctrl+T or `/transcript`, copy complete replies and press `p` to read or copy the original question. ([#141](https://github.com/waht41/rejelly/pull/141))
- Withdraw a submission before visible output or committed tool progress. Restore its tokens and attachments ahead of the current draft without losing newer input. ([#148](https://github.com/waht41/rejelly/pull/148))
- Open tool and answer browsers in an alternate screen to preserve scrollback, and correct tool transcript viewport sizing. ([#155](https://github.com/waht41/rejelly/pull/155))
- Ring the interactive terminal bell for approval requests and when turns lasting at least 10 seconds finish or fail. ([#165](https://github.com/waht41/rejelly/pull/165))
- Use `/schedule` for one-off timers and recurring cron wakeups. Wakeups queue behind active work; `/clear`, `/resume` and exit clear schedules. ([#167](https://github.com/waht41/rejelly/pull/167))
