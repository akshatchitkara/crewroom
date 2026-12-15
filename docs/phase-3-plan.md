# Phase 3 plan: adapters for other agent tools

Status: **approved** by the user on 15 Dec 2026. Codex and Copilot adapters ship marked **experimental** (no real data on the build machine). Size: 3 to 4 days.

## Goal

crewroom shows sessions from more than Claude Code. Sessions from **OpenAI Codex CLI** and **GitHub Copilot CLI** appear on the same board, inbox, cost view and office as Claude Code sessions, each labelled with the tool it came from. Adding a later tool (Gemini CLI, OpenCode, Cursor) should mean writing one adapter folder, not changing the core.

## Why these two first

Research checked on 15 Dec 2026 compared Codex CLI, Copilot CLI, Gemini CLI, Cursor CLI and OpenCode.

| Tool | Session files | Live "needs you" | Notes |
|---|---|---|---|
| **Codex CLI** | Append-only JSONL: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | `PermissionRequest` hook | Large user base. The format is internal, so the parser checks the version. |
| **Copilot CLI** | Append-only JSONL: `~/.copilot/session-state/<id>/events.jsonl` | `permissionRequest` and `notification` hooks, plus sub-agent events | Best-documented hooks of the five. |
| Gemini CLI | JSON, maybe rewritten whole on each change; the format is disputed | `Notification` hook (`ToolPermission`) | Its future is unclear. Later. |
| OpenCode | SQLite database | Plugin events, not verified | Biggest user base, but needs a database poller. Later. |
| Cursor CLI | SQLite, undocumented | Hooks reported unreliable | Last. |

Both picks write files that only grow, like Claude Code, so they reuse the tailing, resume offsets and import that already exist.

## Scope

### 1. Core: any tool, not just Claude Code
- **Tool labels.** Each session shows which tool it comes from, as a small label on the Board, Timeline, Inbox and the office text list. The office gives each tool's people a different-coloured name tag.
- **Resume commands.** The Inbox copies the right one for each tool: `claude --resume <id>`, `codex resume <id>` or `copilot --resume <id>`. Each command is checked against the tool's own help text before it ships.
- **Prices.** OpenAI models get prices only where checked against OpenAI's official pricing page, with the date noted. Anything unchecked shows as "no price known", never as a guess.
- **Copilot spend.** Copilot is billed per request, not per token, so its sessions show token counts but no dollar figure, with a note explaining why.
- **Adapters only run when their tool is present.** An adapter starts only if its folder exists (`CODEX_HOME` or `~/.codex`; `COPILOT_HOME` or `~/.copilot`). The header lists what is watched, for example "Watching: Claude Code, Codex".
- **One hook address per tool:** `/api/hook/codex`, `/api/hook/copilot`, and `/api/hook` for Claude Code. All of them need the same token as now.

### 2. Codex CLI adapter
- Tails `rollout-*.jsonl` files (records `session_meta`, `response_item`, `event_msg`) and turns them into crewroom's events:
  - prompts
  - tool calls and their results
  - the session's working folder, model and git branch
  - token usage from `token_count`
- **Privacy rules as for Claude Code.** Tool arguments are reduced to a short, redacted summary. Tool output is read only to count tests and is never stored.
- **Unknown records never crash it.** They are counted, and `npm run spike:report` reports them per Codex version, so format changes are visible.
- **Hooks.** `crewroom hooks install --tool codex` adds the same kind of curl hook to Codex's hook config, for `PermissionRequest` and session end. It uses the same flow as now: shows the change, asks first, writes a backup and can be removed. The exact config keys are checked against the Codex docs during the build.

### 3. Copilot CLI adapter
- Tails `session-state/*/events.jsonl` (and the older `<id>.jsonl` layout) into the same events. That includes sub-agents, which Copilot reports with their own ids.
- **Hooks.** `crewroom hooks install --tool copilot` writes `~/.copilot/hooks/crewroom.json`, a file of its own, so your other Copilot hooks stay untouched. It covers `permissionRequest`, `notification`, `subagentStart`, `subagentStop` and `sessionEnd`.

### 4. Tests
- Unit tests on synthetic records for each format: one set per tool, written from the parsers the research found. No real transcripts are committed.
- An e2e test with one Claude Code, one Codex and one Copilot session on the board: the right label, a needs-you item from each tool's hook, and the right resume command.

## Order of work
1. Core: tool labels, resume command per tool, per-tool hook address, adapters starting only when present.
2. Codex adapter and its hooks.
3. Copilot adapter and its hooks.
4. Prices that can be checked, README, and release 0.2.0 (after your approval).

## Acceptance criteria
1. With Claude Code, Codex and Copilot sessions present, all three appear on the board with the right tool label within 3 seconds.
2. A Codex or Copilot permission prompt reaches the Inbox within 2 seconds of the hook firing, with the right resume command.
3. A machine without Codex or Copilot behaves exactly as now: no errors, and nothing extra in the header.
4. An unknown record type is counted, not fatal, and shows in `spike:report`.
5. No tool output or secret is stored. The secret test from phase 1 is repeated for each new format.
6. All gates are green and CI passes on macOS, Linux and Windows.

## Risk: no real data on this machine
Codex and Copilot aren't used here (only an empty `~/.copilot` folder exists), so both adapters would be built from formats documented by third-party parsers. Their record layouts aren't officially documented and have changed before. To lower the risk, either:
- you install one or both tools and run one short session (a few prompts and one tool call), so the parsers can be checked against real files that are never committed; or
- the two adapters ship marked **experimental** until someone with real sessions confirms them.

## Not in phase 3
- Gemini CLI, OpenCode and Cursor adapters: later, each as its own small change.
- Team builder: phase 4.
- Starting or stopping agents: a later opt-in phase.

## Acceptance (15 Dec 2026)
| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | All three tools on the board with the right label | Met (synthetic data) | e2e "Codex and Copilot sessions show with their tool…" |
| 2 | Codex and Copilot permission prompts reach the Inbox with the right resume command | Met (synthetic data) | Same e2e: hooks to `/api/hook/codex` and `/api/hook/copilot/permissionRequest`, `codex resume cx-api`, `copilot --resume=cp-web` |
| 3 | No Codex or Copilot: behaves as before | Met | Adapters load only when `present()`; header line hidden with only Claude Code; earlier e2e unchanged |
| 4 | Unknown record types counted and shown in `spike:report` | Met | Unit tests (`status: 'unknown'`); report has a section per tool |
| 5 | No tool output or secret stored | Met | Unit tests per format: prompt secret redacted, tool output absent, `.env` path hidden |
| 6 | Gates green, CI on 3 OSes | Met | CI run 49484479854: macOS, Linux (Node 22, 24), Windows |

Not checked against real Codex or Copilot sessions (none on this machine), hence **experimental**.
