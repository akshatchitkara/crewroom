# crewroom

A local console that shows what your coding agents are doing: a live board, a timeline for each agent, a "needs you" inbox, spend, and a pixel-art office where your agents sit at their desks.

It works with Claude Code first. Other agent tools plug in through adapters later.

> Status: early. Read-only: it never starts, stops or changes an agent. Nothing leaves your machine.

## Try it

Needs Node 22.18 or newer.

```sh
npm install
npm start                 # http://127.0.0.1:4870, opens your browser
```

It reads Claude Code transcripts from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), starting with the last 24 hours. Click **Import all history** to read the rest.

### Permission prompts in the inbox (optional)

Transcripts do not show when Claude is waiting for your permission. A small hook does:

```sh
npm start -- hooks install            # your user settings; shows the change and asks first
npm start -- hooks install --scope project   # this folder only (.claude/settings.local.json)
npm start -- hooks remove
```

- The hook is one `curl` call: silent, with a 0.3 s cap, and it never fails.
- It runs only on Notification, PermissionRequest, SubagentStart, SubagentStop, SessionEnd and UserPromptSubmit. Ordinary tool calls are not hooked, so they cost nothing extra.
- Your other hooks are kept, and a backup of the settings file is written first.

## What you see

- **Board:** sessions grouped by project, with status, branch, model, agents working, tokens, spend and last activity.
- **Timeline:** tool calls, files, commands, test results, blocked hooks and your prompts, for the lead or any sub-agent.
- **Inbox:** permission prompts, questions and waits across all projects, oldest first.
- **Cost:** API-equivalent spend by project, model and agent role for today, 7 days, 30 days or all stored history. This is what the usage would cost at API prices, not your bill on a subscription.
  - Session totals come from Claude Code's own figures.
  - Spend per agent is an estimate from tokens.
- **Office:** the chosen session's lead and sub-agents at their desks. The Board tab has the same information as text.

## Privacy

- Listens on 127.0.0.1 only. Requests with any other Host header are rejected, and hook posts need a token kept in a 0600 file.
- Never reads request bodies or file contents. Tool output is read only to count tests, and is never stored.
- Prompts are kept in full, with secrets hidden first; `.env` paths become `[secret file]`.
- Data lives in `~/.crewroom/` (database mode 0600). Events older than 90 days are removed.
- No telemetry.

## Development

```sh
npm run verify       # type check + unit tests (synthetic data only)
npm run e2e          # Playwright + axe; first run: npx playwright install chromium
npm run build        # compile to dist/ (what npx runs)
npm run spike:report # parse every local transcript, print counts per Claude Code version
```

Design notes: [docs/spike-0.md](docs/spike-0.md), [docs/phase-1-plan.md](docs/phase-1-plan.md).
