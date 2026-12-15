# Phase 1 plan: read-only tracker

Status: **approved** by the user on 15 Dec 2026 (spend per agent: estimate from tokens, labelled; retention: 90 days). Size: 3 to 4 days.

## Goal

A tracker you can leave running all day. It survives restarts, shows every Claude Code session and sub-agent across your projects, tells you when one needs you, and shows spend. It stays read-only: it never starts, stops or changes an agent.

## Scope

### 1. Storage that survives restarts
- Use SQLite through Node's built-in `node:sqlite`, so there is no new dependency. The database is `~/.crewroom/crewroom.db`, created with mode 0600.
- Tables:
  - `events`: id, ts, runtime, session, agent, kind, json.
  - `file_offsets`: path, offset, size, mtime. A restart picks up where it stopped instead of reading every file again.
- History import is **Import all history**, a button or `crewroom import`. It runs in the background with progress. Startup itself loads only the last 24 hours.
- Retention is a setting, defaulting to 90 days. Old events are deleted in the background.

### 2. Claude Code adapter: fixes from the spike
- Watch the sub-agent `.meta.json` files live. When `finished: true` appears, emit `agent.stop`, so the agent leaves its desk.
- Count tests only when the matching command looks like a test run: `test`, `vitest`, `jest`, `pytest`, `playwright`, `e2e`, `verify`, or a known runner banner.
- Interactive test of the Notification and PermissionRequest hooks, recording their real field names.

### 3. Hooks: installed only with your consent
- `crewroom hooks install [--scope user|project]` shows the exact change to `settings.json` and asks before writing.
- `crewroom hooks remove` undoes it.
- The hook is one `curl` command (`-m 0.3`, `|| true`). It goes only on Notification, PermissionRequest, SubagentStart, SubagentStop, SessionEnd and UserPromptSubmit, with no per-tool-call hooks.
- Existing hooks are kept as they are. A backup of `settings.json` is written first.

### 4. Views
- **Board:** sessions grouped by project, showing status, branch or worktree, model, number of agents working, tokens, API-equivalent spend and last activity. Filters: active only, by project. It works by keyboard and passes an axe check.
- **Timeline:** one per session or agent. It shows tool calls, files, commands, test counts, hook runs (blocked ones highlighted) and your prompts in full text. It can filter by kind.
- **Needs-you inbox:** permission prompts, questions and idle waits across all projects, oldest first.
  - Each item has **Copy resume command** (`claude --resume <id>`) and **Open folder in VS Code**.
  - The browser tab title shows the count, for example "(2) crewroom".
- **Cost:** spend by project, model and agent for today, 7 days and 30 days, labelled "API-equivalent spend, not your bill on a subscription".
- **Office:** stays as in the spike. Rooms per project and the CC0 pack come in phase 2.

### 5. Command line
- `npx crewroom` starts the server and opens the browser.
- Commands: `crewroom import`, `crewroom hooks install|remove`, `crewroom --port`.

### 6. Tests and gates
- Unit tests on synthetic records, with one fixture per Claude Code transcript shape seen in the spike (1.0 and 2.1.3xx). Real transcripts are never committed.
- An end-to-end test with Playwright and axe on the board, inbox and timeline, using the demo data. This adds `playwright` and `@axe-core/playwright` as dev dependencies only.
- Gates before merge: `npm test`, `npm run typecheck`, `npm run e2e`.
- Once the repository is on GitHub, add GitHub Actions on macOS, Linux and Windows.

## Order of work
1. SQLite store and file offsets, then restart and backfill.
2. Adapter fixes: `finished` flag and test-count rule.
3. Board grouped by project, then timeline, then inbox.
4. Cost view.
5. Hooks install and remove, then the interactive test for Notification and PermissionRequest.
6. Command line, then e2e and axe.

## Acceptance criteria
1. After a restart, the board shows the same sessions within 3 seconds, without reading every transcript again.
2. A sub-agent that finishes leaves the "working" count within 5 seconds.
3. With hooks installed, a permission prompt in any project appears in the inbox within 1 second. It clears once you answer it.
4. With hooks not installed, everything else still works. The inbox says that permission prompts need hooks, and offers the install command.
5. Spend by project and model matches the totals that Claude Code's `cost-state` reports for the same sessions. Spend per agent depends on question 1.
6. No secret from the test fixtures appears in the database, the API or the page.
7. The board, inbox and timeline pass axe and work by keyboard only.

## Not in phase 1
Rooms per project and the sprite pack (phase 2). Conflict warnings, worktrees and ports, load guard and memory viewer (phase 3). Team builder (phase 4). Any action that starts or changes an agent.

## Questions
1. **Spend per agent.** `cost-state` reports a total for each session, not for each sub-agent. To show spend per agent, crewroom would estimate it from tokens using a price table it ships with, labelled "estimate". Should it do that, or show tokens only for each agent?
2. **Retention:** is 90 days right?

## Acceptance status (15 Dec 2026)

| # | Criterion | Result |
|---|---|---|
| 1 | Restart shows the same sessions within 3 s | Pass: 0.3 s for 7 sessions (first start 3.8 s) |
| 2 | A finished sub-agent leaves "working" within 5 s | Pass: about 0.1 s, timed live |
| 3 | A permission prompt reaches the inbox within 1 s and clears when answered | Pass with a simulated hook (end-to-end test). Still to do: one real interactive permission prompt with hooks installed |
| 4 | Without hooks, everything else works and the inbox says why | Pass (end-to-end test) |
| 5 | Project and model totals match cost-state | Pass (unit test); per-agent spend is labelled "estimate" |
| 6 | No fixture secret in the database, API or page | Pass (end-to-end test reads the database files too) |
| 7 | axe and keyboard only | Pass: no WCAG 2.1 AA violations on Board, Inbox, Cost or Office; the timeline opens by keyboard |

Gates: `npm run verify` (type check plus 26 unit tests) and `npm run e2e` (10 tests) all pass.
