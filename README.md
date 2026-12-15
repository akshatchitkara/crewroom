# crewroom

A local console that shows what Claude Code and its sub-agents are doing. It has a live board, a timeline for each agent, a "needs you" inbox and API-equivalent spend. A pixel-art office shows each project as a room, with your agents at their desks.

![The office: one room per project, each agent at a desk](docs/images/office.png)

> Status: early (0.1). Read-only: it never starts, stops or changes an agent. Nothing leaves your machine.

## Start

Needs Node 22.18 or newer.

```sh
npx crewroom          # http://127.0.0.1:4870, opens your browser
```

It reads Claude Code transcripts from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), starting with the last 24 hours. Click **Import all history** to read the rest. Other options: `npx crewroom --port 4900`, `npx crewroom --no-open`, `npx crewroom import`.

## Permission prompts in the inbox (optional)

Transcripts do not show when Claude is waiting for your permission, but a small hook does. Add it **one** of two ways.

**As a Claude Code plugin (recommended).** crewroom never touches your settings file. Run this in Claude Code:

```
/plugin install crewroom-hooks --marketplace akshatchitkara/crewroom
```

On Claude Code older than 2.1.275, run `/plugin marketplace add akshatchitkara/crewroom` and then `/plugin install crewroom-hooks@crewroom`. To remove it, run `/plugin uninstall crewroom-hooks@crewroom`. The plugin sends events to the default port, 4870.

**From the terminal.** This shows the change, asks first and writes a backup:

```sh
npx crewroom hooks install                   # your user settings
npx crewroom hooks install --scope project   # this folder only (.claude/settings.local.json)
npx crewroom hooks remove
```

How the hook works:
- It is one `curl` call: silent, capped at 0.3 s, and it never fails, so Claude Code is never slowed or blocked.
- It runs only on Notification, PermissionRequest, SubagentStart, SubagentStop, SessionEnd and UserPromptSubmit. Ordinary tool calls are not hooked, so they cost nothing extra.
- If both ways are installed, each event is still counted once.

Claude Code sends the permission notification only after a dialog has waited a few seconds. A prompt you answer straight away may not show up.

## Codex CLI and Copilot CLI (experimental)

crewroom also reads OpenAI Codex CLI and GitHub Copilot CLI sessions when it finds them (`~/.codex` or `CODEX_HOME`; `~/.copilot` or `COPILOT_HOME`). Their sessions get a tool label, and the Inbox copies the right resume command (`codex resume <id>`, `copilot --resume=<id>`).

Both are **experimental**: their session files aren't officially documented, and the parsers were built from Codex's open-source code and from third-party notes, not checked against real sessions. If something looks wrong, run `npm run spike:report` (it prints record types and counts, never content) and open an issue with its output.

Permission prompts need a hook here too. Each command shows the change, asks first and writes a backup:

```sh
npx crewroom hooks install --tool codex     # writes $CODEX_HOME/hooks.json; then trust it with /hooks in Codex
npx crewroom hooks install --tool copilot   # writes ~/.copilot/hooks/crewroom.json (macOS and Linux only)
npx crewroom hooks remove --tool codex      # or --tool copilot
```

Both show tokens but no dollar figure for now: Copilot is billed per request, and OpenAI prices aren't in crewroom's checked price table yet.

## What you see

![The board grouped by project, with the timeline of the selected session](docs/images/board.png)

- **Board:** sessions grouped by project, with status, branch, model, agents working, tokens, spend and last activity.
- **Timeline:** tool calls, files, commands, test results, blocked hooks and your prompts, for the lead or any sub-agent.
- **Inbox:** permission prompts, questions and waits across all projects, oldest first, with a copyable `claude --resume` command.
- **Cost:** API-equivalent spend by project, model and agent role for today, 7 days, 30 days or all stored history. This is what the usage would cost at API prices, not your bill on a subscription.
  - Session totals come from Claude Code's own figures.
  - Spend per agent is an estimate from tokens.
- **Office:** a room for each active project.
  - The lead sits at the head desk in a white shirt. Each sub-agent sits at a desk labelled with its role, and the same role always looks the same.
  - What each character shows:
    - typing: working
    - "!": needs you
    - coffee: idle
    - walking out the door: finished
  - Click anyone to open their timeline.
  - A text list under the drawing gives the same information for keyboard and screen-reader users.

## Privacy

- Listens on 127.0.0.1 only. Requests with any other Host header are rejected, and hook posts need a token kept in a 0600 file.
- Never reads request bodies or file contents. Tool output is read only to count tests, and is never stored.
- Prompts are kept in full, with secrets hidden first; `.env` paths become `[secret file]`.
- Data lives in `~/.crewroom/` (database mode 0600). Events older than 90 days are removed.
- No telemetry.

## Development

```sh
git clone https://github.com/akshatchitkara/crewroom && cd crewroom && npm install
npm start            # run from source
npm run verify       # type check + unit tests (synthetic data only)
npm run e2e          # Playwright + axe; first run: npx playwright install chromium
npm run build        # compile to dist/ (what npx runs)
```

Design notes: [spike](docs/spike-0.md), [phase 1](docs/phase-1-plan.md), [phase 2](docs/phase-2-plan.md).

## Credits

Office art: [Kenney](https://www.kenney.nl)'s Roguelike Characters and Roguelike Indoor packs, released under CC0. The licence files are in [web/sprites](web/sprites). Thank you, Kenney.

## Licence

MIT
