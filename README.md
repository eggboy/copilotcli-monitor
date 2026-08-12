# CoMonitor — GitHub Copilot CLI Menu Bar Monitor

A macOS menu bar plugin that shows real-time status of your [GitHub Copilot CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli) sessions. Built for [SwiftBar](https://github.com/swiftbar/SwiftBar) (also compatible with [xbar](https://xbarapp.com)).

![menubar](https://img.shields.io/badge/macOS-menu%20bar-blue)

## What It Shows

- **Active session** — repository, branch, model, and duration
- **Tool calls** — total count across all tools used
- **Token usage** — combined output + subagent tokens
- **Conversation turns** — user and assistant message counts
- **AIC cost** — billed AI Credits and their dollar value for the session, read from Copilot CLI's own per-request billing rows, with a drill-down breaking the spend down by model and by initiator (agent / user / sub-agent / compaction)
- **Month-to-date cost** — total AI Credits and dollars billed so far in the current calendar month across every session on this machine, since Copilot bills monthly and a single session's cost does not show your actual exposure
- **Todos** — in-progress / pending / blocked / done items pulled live from the per-session `session.db` SQLite store, with a drill-down for the full list
- **Subagents** — active and completed subagents with duration, tool calls, and token stats
- **Skills** — invoked skills with timestamps
- **Inbox** — agent-to-agent inbox messages from `session.db` (unread items bolded)
- **Hooks & MCP health** — recent `hook.end` failures and any failed MCP server connections; a ⚠️ replaces the menu-bar icon while problems are active
- **Running tools** — currently executing tool calls
- **Other sessions** — all other active Copilot CLI sessions in a submenu; click any session to switch the primary display to it (pin), and reset back to auto-selection at any time. Each entry also shows that session's cost to date

The GitHub Invertocat icon appears in your menu bar when a session is active. A grey dot shows when no sessions are running, and ⚠️ appears when the active session has hook or MCP failures.

![Copilot Monitor Example](imgs/Copilot-monitor.png)

## Prerequisites

- **macOS** (required — SwiftBar/xbar are macOS-only)
- **[Bun](https://bun.sh)** (recommended), [tsx](https://github.com/privatenumber/tsx), or Node.js — any TypeScript runtime
- **GitHub Copilot CLI** — the agent must be running to produce session data
- **ShellCheck** (development only) — required for `npm run lint`

## Installation

### 1. Install SwiftBar

```bash
brew install --cask swiftbar
```

Launch SwiftBar from `/Applications` and set a plugin directory when prompted (e.g. `~/Library/Application Support/SwiftBar/Plugins`).

### 2. Install Bun (if not already installed)

```bash
brew install oven-sh/bun/bun
```

### 3. Install the plugin

```bash
git clone https://github.com/eggboy/copilotcli-monitor.git
cd copilotcli-monitor/scripts
./install-menubar.sh
```

The install script will:
1. Detect your SwiftBar or xbar installation (or offer to install SwiftBar via Homebrew)
2. Symlink the `copilot-monitor.5s.sh` wrapper into your plugins directory
3. Make scripts executable

The monitor should appear in your menu bar within 5 seconds.

### Manual Installation

If you prefer to install manually, symlink the wrapper into your SwiftBar plugins directory. The wrapper resolves `copilot-menubar.ts` from the source checkout:

```bash
PLUGINS_DIR="$(defaults read com.ameba.SwiftBar PluginDirectory)"
ln -s "$(pwd)/copilot-monitor.5s.sh" "$PLUGINS_DIR/copilot-monitor.5s.sh"
chmod +x copilot-monitor.5s.sh copilot-menubar.ts
```

## Uninstallation

```bash
cd comonitor/scripts
./uninstall-menubar.sh
```

This removes the symlinks from SwiftBar/xbar's plugins directory. The source files are left untouched.

To also remove SwiftBar:

```bash
brew uninstall --cask swiftbar
```

## How It Works

```
SwiftBar (every 5s)
  └─► copilot-monitor.5s.sh   (bash wrapper — sets PATH, finds runtime)
        └─► copilot-menubar.ts  (TypeScript — parses session data, outputs SwiftBar text)
```

1. **SwiftBar** executes `copilot-monitor.5s.sh` every 5 seconds (the `5s` in the filename controls the refresh interval)
2. The **shell wrapper** sets up the PATH (Homebrew paths aren't available by default in SwiftBar) and delegates to the TypeScript helper using `bun`, `tsx`, or `npx tsx`
3. The **TypeScript helper** reads Copilot CLI's session state from `~/.copilot/session-state/`:
   - `workspace.yaml` — repository, branch, working directory, summary
   - `events.jsonl` — streaming event log with session start, messages, tool executions, subagent activity, skill invocations, hook outcomes, MCP connect/fail status, etc.
   - `session.db` — per-session SQLite store opened **read-only** for the todo list and agent inbox (Bun's built-in `bun:sqlite`, with a Node 22+ `node:sqlite` fallback; sessions whose runtime lacks SQLite simply skip those sections)
   - `inuse.<pid>.lock` — lock files written by a running session. A lock left behind by an abnormal exit is detected by checking whether its PID is still alive, so stale locks don't show up as active sessions
4. Cost comes from a separate, cross-session store, `~/.copilot/session-store.db`, whose `assistant_usage_events` table holds one billing row per model request. The monitor sums `total_nano_aiu` (1e9 nano-AIC = 1 AIC, billed at $0.01) for every session it is about to draw using three indexed queries — a grouped total for all of them, a model/initiator breakdown for the primary, and a month-to-date total — which together cost roughly 3 ms. These figures are deliberately **not** cached: cost accrues per request, independent of the `events.jsonl` size that the stats cache is keyed on
5. Derived stats are cached at `~/.copilot/.comonitor-cache/<sessionId>.json`. On each tick the helper tail-reads only the new bytes appended to `events.jsonl`, so the 5 s budget stays tight even when the session-state directory has hundreds of historical sessions. Lock scans are cached separately in `locks.json`, keyed on each session directory's mtime. Cache entries for deleted sessions are pruned automatically.
6. Sessions are sorted by lock status (active first) then recency. The most recent active session gets the full display; other active sessions appear in a compact submenu
7. Output follows the [SwiftBar plugin format](https://github.com/swiftbar/SwiftBar#plugin-api): pipe-delimited lines with styling parameters. Because that format splits each line on its **first** `|`, session-derived text (summaries, commit messages, tool output) has any `|` replaced with `│` and control characters stripped before it is emitted

## Configuration

The refresh interval is controlled by the filename. Rename the plugin to change it:

| Filename | Refresh Rate |
|---|---|
| `copilot-monitor.5s.sh` | Every 5 seconds (default) |
| `copilot-monitor.10s.sh` | Every 10 seconds |
| `copilot-monitor.30s.sh` | Every 30 seconds |

## Limitations

- **Copilot CLI only** — This monitors [GitHub Copilot in the CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli) (the terminal agent). It does **not** monitor Copilot Chat in VS Code, JetBrains, or other editors, as those use different session state mechanisms.
- **macOS only** — SwiftBar and xbar are macOS applications. There is no Linux or Windows support.
- **No live context-window meter** — Copilot CLI only emits authoritative token counts in `session.compaction_*` and `session.shutdown` events, so a useful live readout isn't possible before the first compaction. Per-turn events carry `outputTokens` only. The monitor reports cumulative output + subagent tokens instead.
- **Todos / inbox / cost require an SQLite-capable runtime** — Bun has `bun:sqlite` built in (recommended). Node 22 needs `--experimental-sqlite`; Node 24+ has `node:sqlite` enabled by default. Without one of those, the Todos, Inbox, and cost sections are hidden silently; the rest of the monitor continues to work.
- **Cost matches GitHub's billing basis, but is not an invoice** — the AIC figures are summed from Copilot CLI's own per-request billing rows. Every rate implied by those rows (`costPerBatch ÷ batchSize`, at $0.01/AIC) matches [GitHub's published per-token pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) exactly, across all models and all four token types, so the totals are denominated in real billing units. All initiators are included — GitHub tracks credits "across the entire session, including model calls, subagents, and background work like compaction" — as are cached-token reads, which bill at ~10% of the input rate and typically dominate the total. What the monitor does **not** model is plan allowances, included quota, or discounts, so it shows gross usage rather than an amount owed.
- **The monitor only sees CLI sessions on this machine** — Copilot usage in an IDE, on github.com, or on another host draws from the same credit pool but is invisible here, so the month-to-date figure is a floor, not a total. For the authoritative counter, including your quota and reset date, use `gh api /copilot_internal/user --jq .quota_snapshots` (needs the `user` scope: `gh auth refresh -h github.com -s user`). On an organization or enterprise seat, that usage draws from a pooled allowance rather than being invoiced to you personally — a personal billing report (`gh api "/users/USER/settings/billing/usage?year=YYYY&month=M"`) will then show no Copilot lines at all.
- **The monitor's total can exceed what `/usage` shows in the CLI** — the monitor deliberately counts every billed row. If the two disagree, the monitor's figure is the more conservative one to budget against.
- **Read-only** — The monitor only reads session state files. It cannot control, pause, or interact with Copilot CLI sessions.
- **Session discovery** — Sessions are discovered from `~/.copilot/session-state/`. If the Copilot CLI changes its session storage location or format, the monitor will need to be updated.

## Development

Install dev dependencies with `npm install` and install ShellCheck with `brew install shellcheck`. Then run `npm run lint` to check the TypeScript helper with ESLint and `scripts/*.sh` with ShellCheck. Use `npm run typecheck` for a strict TypeScript sanity check.

## Releasing

The running version is shown at the bottom of the menu; click it to open the [changelog](CHANGELOG.md).

Cut a release with a single command:

```bash
npm version patch   # or: minor / major
```

That lints, typechecks, bumps `package.json`, mirrors the new number into the plugin's `xbar.version` header so SwiftBar's plugin browser agrees, then commits and tags it. Add the release notes to `CHANGELOG.md` before running it, and `git push --follow-tags` afterwards.

Then publish the GitHub release from the changelog entry:

```bash
gh release create "v$(node -p 'require("./package.json").version')" \
  --notes-file <(npm run --silent release-notes)
```

`CHANGELOG.md` keeps one long line per paragraph rather than hard-wrapping. GitHub renders release notes with GFM hard line breaks, so a wrapped source would show ragged breaks mid-sentence; leaving it unwrapped means the section copies across verbatim and `release-notes.sh` never has to reformat anything.

## License

MIT
