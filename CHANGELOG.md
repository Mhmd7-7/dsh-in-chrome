# Changelog

All notable changes to DSH in Chrome are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version in
`package.json` tracks the DSH host bundle (the extension ships with it, since
`extension/manifest.json` and the panel are reloaded together).

The project is pre-1.0: minor versions may change behaviour, and the panel is
expected to be reloaded after every update.

## [Unreleased]

### Fixed

- Works with DeepSeek Harness 0.3.0 again. The host plugin no longer imports the
  removed `@deepseek-ai/dsh-tool-executor-native`, scopes panel turns through the
  new tool guard and `system-prompt/assemble` hook, reads the model catalog from
  `modelController`, detects subagents with `subagents.rootOf`, and follows live
  replies from the new `agent/assistant-stream` frames. Older 0.2.x hosts keep
  working through fallbacks.

### Added

- **Automatic pairing.** The extension now finds the local DSH bridge and pairs by itself, so
  nothing is pasted from `browser-bridge.json` any more. The host hands the token only to
  this extension: the manifest now pins a stable extension ID with a `key`, and the bridge
  answers `POST /api/dsh/browser-control/pair` only when the browser reports that exact
  extension origin (web pages cannot forge it). It re-pairs on its own when DSH restarts with
  a new token or port. Manual setup stays available as a fallback. Reload the unpacked
  extension once: the pinned ID replaces the old random one.
- A blue frame and a **DeepSeek is working here** label with a **Stop** button
  on the tab being worked on, for the whole turn. It is left out of the
  screenshots the model receives, and DSH clicks pass through the button.
  Stop ends every turn and background task on that tab; finished actions are
  not undone.
- One status area above the message box that says whether DSH is working,
  waiting, finished, stopped, failed, paused, needs you, or cannot be reached.
  It is driven by DSH session events, the running browser tool and saved tasks,
  with elapsed time and the next check when known.
- First-time setup in three steps (connect, tab, conversation), with the bridge
  file paste as the main way to connect and manual URL and token behind
  **Manual setup**.
- A `GET /work` bridge route. It needs the updated Host: against an older one
  the panel falls back to tasks and the busy flag, with less detail.
- Context usage beside the message box: a ring and percentage for the active
  model, with a popover showing token counts, capacity and a breakdown. Figures
  the provider did not report are marked `~` as estimates.
- The model menu shows each model's context capacity.

### Changed

- The target tab, conversation list and **New chat** are always on screen.
  Settings is down to Safety, Appearance, Connection and a collapsed Advanced
  group, and no longer reopens by itself.
- The activity bar, task card and composer Stop are replaced by the status area,
  with **Stop response**, **Stop action** and **Cancel task** named for what they
  stop. Check intervals and **Pause task** are under **Task details**.
- Reasoning effort is collapsed under **Advanced** in the model menu.
- The model picker and reasoning effort moved to a bar below the message input,
  which also holds Send. The header icon and the Settings dropdown
  for models are gone.
- The README opens with a four-step quick start in English and Arabic, a table
  of the state each step should show, and a screenshot of the expected
  **Running** component, so a fresh install is never a guess. It also warns that
  a local install links this folder: moving it makes DSH skip the bundle.
- Installation states what DeepSeek Harness asks of a third-party bundle:
  **Add plugin** installs it switched off and offers **Enable now** once, while
  the agent's one-step install enables it in the same call. After either, the
  component starts with DSH on every launch. The bundle patch states
  `disabled: false`, and the panel's waiting step points at that switch when the
  bridge is unreachable.

## [0.7.9] - 2026-12-08

### Added

- `CHANGELOG.md`, recording the history back to the first 0.3.1 bridge.

## [0.7.8] - 2026-12-06

### Added

- MIT `LICENSE`, a README preview image, and publication metadata (repository
  description, topics, and preview).
- Arabic and English translations for the custom-CSS and copy-chat strings.

### Changed

- Panel turns are scoped under `tools.get`, so a fresh conversation skips skill
  discovery before the first message.
- A long-running task keeps its continuity when the panel reconnects instead of
  restarting its wait loop.

### Removed

- An unreproduced course-lesson row from the acceptance evidence.

## [0.7.7] - 2026-12-05

### Added

- Chrome's own pages (`chrome://`, extension pages) appear in the target picker
  along with the reason they cannot be driven.

### Changed

- Extensions are inspected and toggled through `chrome.management` rather than
  by scripting the `chrome://extensions` page, which Chrome does not allow.

## [0.7.6] - 2026-12-05

### Added

- A panel-only custom CSS box, `docs/custom-css.md`, and a black/orange theme.

### Changed

- The generated theme stylesheet header no longer carries the author's local
  paths.

## [0.7.5] - 2026-12-04

### Changed

- Cursor sprites now use the final orange and blue plane artwork.

## [0.7.4] - 2026-12-04

### Added

- The panel detects a stale unpacked extension build and says so.

## [0.7.3] - 2026-12-04

### Removed

- The old vector plane drawing; the sprite is the only cursor art.

## [0.7.2] - 2026-12-04

### Changed

- The AI mouse cursor is drawn from the supplied plane artwork.

## [0.7.1] - 2026-12-04

### Added

- A two-theme AI mouse cursor setting.
- Real conversation titles in the panel, and a user-set task wait cadence.
- A stalled task wait breaks instead of looping silently.
- The pinned DSH cursor hides after 5s idle and returns on use.

## [0.7.0] - 2026-12-02

### Added

- Durable background tasks that survive a panel reload.
- Eval-style page tools and automatic screenshots.
- An eased DSH cursor with click, scroll, type, and drag feedback.
- Coordinate clicks through `chrome.debugger`, with in-page activity shown.

## [0.6.1] - 2026-11-30

### Added

- The whale app icon everywhere.

## [0.5.0] - 2026-11-28

### Changed

- DSH replies stream live, recorded reasoning is shown, and the panel adopts the
  active tab.
- Page context is read in the Host, not in the panel.

## [0.3.1] - 2026-11-26

### Added

- First public bridge: a side-panel conversation bound to one Chrome tab, page
  context, and a black-blue theme.
