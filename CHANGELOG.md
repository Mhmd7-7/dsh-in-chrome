# Changelog

All notable changes to DSH in Chrome are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version in
`package.json` tracks the DSH host bundle (the extension ships with it, since
`extension/manifest.json` and the panel are reloaded together).

The project is pre-1.0: minor versions may change behaviour, and the panel is
expected to be reloaded after every update.

## [Unreleased]

### Added

- Search the quick tab and model pickers by title, site, model or provider. Arabic search accepts words with or without diacritics. The arrow keys move between matches and Enter selects one.
- Arabic quick prompts insert Arabic text into the composer. Browser activity and Stop controls have distinct Arabic labels.

### Fixed

- In Arabic, the composer and search placeholders start on the right. Typed text still follows its own direction.
- Retry and ↑ recall use the selected conversation. Retrying an unchanged draft after a lost connection reuses its submission ID, so the Host can return the original receipt.
- Delayed stream updates, history loads and tool activity preserve newer replies. Clear view stays cleared until new activity or an explicit restore.
- Browser actions can appear between numbered thinking stages without splitting the group. Copy chat includes every action in a group.
- The activity bar’s Stop button cancels the displayed browser action and its owning turn. The composer’s Stop button only cancels the selected conversation. The worker waits for the stop request before reporting the command result.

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
