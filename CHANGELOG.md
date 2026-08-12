# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Releases before `1.1.0` were never tagged. Those entries are reconstructed
> from git history and grouped by the date the work landed, so they are a
> summary rather than a precise record.

## [Unreleased]

### Security

- Bumped the transitive `brace-expansion` dev dependency (via `eslint` ->
  `minimatch`) from 5.0.6 to 5.0.9, clearing three denial-of-service
  advisories. Lockfile only; the plugin does not load `node_modules` at
  runtime, so this affects the lint toolchain rather than the menu bar.

## [1.1.0] - 2026-08-12

The first tagged release. Adds cost reporting, fixes two correctness bugs and
one output-safety bug, and cuts the runtime of a refresh by roughly two thirds.

### Added

- **AIC cost reporting.** The menu now shows what the current session has cost,
  in AI Credits and US dollars, read from Copilot CLI's own per-request billing
  rows in `~/.copilot/session-store.db`. A submenu breaks the spend down by
  model and by initiator (agent / user / sub-agent / compaction).
- **Month-to-date cost**, totalled across every session recorded on this
  machine, because Copilot bills monthly and a single session's cost does not
  show real exposure.
- **Per-session cost** on each row of the Other Sessions submenu.
- **Version line** in every render path, linking to this changelog. SwiftBar
  otherwise gives no indication of which copy of the plugin is installed, which
  made a stale deploy impossible to spot.
- `npm version <patch|minor|major>` now lints, typechecks, syncs the version
  into the plugin's `xbar.version` header, commits, and tags in one step.

### Fixed

- **Dead sessions appeared active.** Lock files were trusted on existence
  alone, so a crashed or killed session kept its lock and went on being
  reported as running. Locks are now validated against a live PID — 19 of 28
  locks present during testing were stale.
- **Menu output could be corrupted by session data.** SwiftBar splits each line
  on the first `|`, so any label containing one (a file path, a tool argument, a
  commit message) truncated the label and had its remainder parsed as menu
  parameters — which can attach a clickable `bash=` action. All output now goes
  through a single `emit()` that escapes `|` and strips control characters.
- **`workspace.yaml` block scalars were misparsed**, producing wrong values for
  multi-line fields.

### Changed

- Warm refresh runtime reduced from ~140 ms to ~40 ms.
- Peak memory during a cold parse reduced from ~347 MB to ~145 MB.
- Cost is deliberately excluded from the on-disk stats cache: it accrues per
  request, independent of the `events.jsonl` size the cache is keyed on, so
  caching it would serve stale figures.

### Documentation

- README documents the cost feature, the billing basis, and how to reconcile
  the local figure against GitHub's authoritative counter
  (`gh api /copilot_internal/user --jq .quota_snapshots`).
- Recorded that the personal billing REST endpoint returns no Copilot lines at
  all on an organization or enterprise seat, where usage draws from a pooled
  allowance instead.

### Verified

The rate implied by every local billing row (`costPerBatch ÷ batchSize`, at
$0.01 per AI Credit) matches [GitHub's published per-token pricing][pricing]
exactly, across all models and all four token types, so the totals are
denominated in real billing units rather than estimated.

[pricing]: https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing

## [1.0.1] - 2026-06-06

### Added

- Context window, todos, inbox, and hooks/MCP health panels, plus an on-disk
  stats cache.
- Tool-call failure reporting: a per-tool failed count and a panel of recent
  failures.
- TypeScript and shell linting (`eslint`, `shellcheck`, `tsc --noEmit`).

### Removed

- The context-window panel, which turned out to be renderable only after
  compaction and so was blank most of the time.

## [1.0.0] - 2026-04-12

### Added

- Initial SwiftBar/xbar menu bar monitor for GitHub Copilot CLI sessions.
- Detection of user-level `copilot-instructions.md` and `CLAUDE.md` (2026-05-08).
- MIT license.

[Unreleased]: https://github.com/eggboy/copilotcli-monitor/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/eggboy/copilotcli-monitor/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/eggboy/copilotcli-monitor/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/eggboy/copilotcli-monitor/releases/tag/v1.0.0
