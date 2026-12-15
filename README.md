# crewroom

A local console that shows what Claude Code and its sub-agents are doing, and Codex CLI and Copilot CLI too (experimental). It has a live board, a timeline for each agent, a "needs you" inbox, API-equivalent spend, and pointers to wasted tokens such as cache rebuilds, loops and repeated reads. A pixel-art office shows each project as a room, with your agents at their desks.

![The office: one room per project, each agent at a desk](docs/images/office.png)

> Status: early. Read-only unless you turn on [starting agents](#starting-agents-opt-in). Nothing leaves your machine.

## Start

Needs Node 22.18 or newer. Works on macOS, Linux and Windows (each is tested in CI).

```sh
npx crewroom          # http://127.0.0.1:4870, opens your browser
```

It reads Claude Code transcripts from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), starting with the last 24 hours. The page opens straight away and fills in as that day is read; the terminal says when it is done. Click **Import all history** to read the rest.

| Option | What it does |
|---|---|
| `--port N` or `CREWROOM_PORT=N` | Use another port (default 4870). |
| `--no-open` | Don't open the browser. |
| `CREWROOM_HOME=<folder>` | Keep crewroom's data somewhere other than `~/.crewroom`. |
| `CREWROOM_BACKFILL_HOURS=N` | How much recent history to read at start (default 24). |
| `CREWROOM_NO_RUNS=1` | Force [starting agents](#starting-agents-opt-in) off on this machine, whatever the config says. |
| `--yes` or `-y` | Confirm a change without asking. Needed when not running in a terminal. |
| `npx crewroom import` | Read all stored history into the database. |
| `npx crewroom --help` | List every command. |

## Permission prompts in the inbox (optional)

Transcripts do not show when Claude is waiting for your permission, but a small hook does. Add it **one** of two ways.

**As a Claude Code plugin (recommended).** crewroom never touches your settings file. Run this in Claude Code:

```
/plugin install crewroom-hooks --marketplace akshatchitkara/crewroom
```

On Claude Code older than 2.1.275, run `/plugin marketplace add akshatchitkara/crewroom` and then `/plugin install crewroom-hooks@crewroom`. To remove it, run `/plugin uninstall crewroom-hooks@crewroom`.

The plugin always sends events to port 4870 and reads its token from `~/.crewroom`. **If you use `--port` or `CREWROOM_HOME`, install from the terminal instead**, with the same port, e.g. `npx crewroom hooks install --port 4900`. Otherwise prompts never reach the Inbox, and nothing reports an error.

**From the terminal.** This shows the change, asks first and writes a backup:

```sh
npx crewroom hooks install                   # your user settings
npx crewroom hooks install --scope project   # this folder only (.claude/settings.local.json)
npx crewroom hooks install --port 4900       # if crewroom runs on another port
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
  - A model that isn't in crewroom's checked price table (including a new Claude model ID) shows tokens but no dollar figure.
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
- **Setup:** for each project, the plugins, skills, agents and MCP servers it loads, what they add to every session, what you used in the last 30 days, and how helper plugins such as TokenEconomizer are doing. See [Your Claude Code setup](#your-claude-code-setup).

## Wasted tokens

crewroom points at places where agents spend tokens for nothing, across every session and sub-agent. Everything is worked out from data it already reads, so it spends no tokens itself.

- **Cache rebuilds.** When a session's prompt cache goes cold, the whole context is billed again at 1.25× or 2× the input price. The Timeline shows each rebuild with its cost and a likely cause: you were away longer than the cache lasts, the model was switched, or the session was just compacted. The Cost tab adds them up per session and sub-agent.
- **Warm-cache clock.** Each item waiting in the Inbox says how long its cache stays warm, then what answering will cost once it has gone cold.
- **Loops.** "Same command failed 3 times in a row" or "same tests failing" shows on the Board and in the Inbox's *Worth a look* section, which has a Mute button for deliberate red-green work.
- **Edit conflicts.** Two agents editing the same file in the same folder. Worktrees don't count.
- **Spending while you're away.** Requests with no prompt from you, e.g. from `/loop`, background check-ins or idle compaction.
- **Context gauge and compactions.** The Board shows how full each session's context is, and the Timeline marks each compaction.
- **Start-up context and hook health.** These Cost-tab panels track the tokens every session starts with, and how slow each hook is and how often it blocks.
- **Allow rules for prompts you keep seeing.** A Bash command asked for 5 or more times in a week, in 2 or more sessions, becomes a suggestion with a command to copy:

  ```sh
  npx crewroom allow add 'Bash(npm run test *)' --scope local   # or project, or user
  npx crewroom allow remove 'Bash(npm run test *)'
  ```

  The command shows the change, asks first and keeps a backup. crewroom only adds narrow rules (one program and subcommand) and never suggests destructive or network commands.

- **Repeated work.** In the Timeline, *Files agents keep re-reading* lists files and searches repeated 5 or more times in a project over a week. When the lead is selected, a note flags sub-agents that read the same things. *Prompts and what they led to* shows, for each of your prompts, the requests, tokens, dollars, files edited and test result, and whether you followed up within 2 minutes.
- **Sub-agent models.** The Cost tab shows, for each sub-agent role, how much of its work only looked (read, searched, fetched) and what the same tokens would cost on Sonnet 5.5. If the role has an agent file, a command to copy changes only its `model:` line, after showing the change and asking:

  ```sh
  npx crewroom agent model Explore sonnet --scope project   # or user
  ```

To spot repeats, crewroom keeps each Bash command's program and subcommand (e.g. `npm run test`) and a keyed hash of it that only matches on this machine. The command itself is never stored.

## Your Claude Code setup

Everything you install adds text to every session: each plugin's and skill's description, each agent's description, each MCP server's tool list. The **Setup** tab, or `npx crewroom setup` in a project folder, shows for each project:

- **What is installed:** plugins (on or off), your own and the project's skills, agent files and MCP servers.
- **What it costs every session,** before you type anything. Plugin figures come from Claude Code's own `claude plugin details`; for your own skills and agents they are estimates from the description length. MCP servers' tool lists are not counted (run `/context` in Claude Code to see them).
- **Not used in 30 days,** most expensive first, with the command to turn each one off for you to copy. Skill calls, slash commands you type, MCP tool calls and sub-agent runs count as use. Plugins that work through hooks are not listed, because they work without being called.
- **Agent file checks:** a missing name or description, two files with the same name, a user agent hidden by a project agent of the same name, field names Claude Code ignores without telling you (such as `permission_mode`), and fields plugin agents ignore. Agents are matched by their `name:` line, as Claude Code does, so a renamed file is found too.
- **Helpers:** if you use TokenEconomizer, what it reports about itself (its settings, facts learned, tools it proposes to leave out, its warnings) and a pointer to review a proposal. If you use Anthropic's claude-code-setup or claude-md-management plugins, the command to ask them for a review, with crewroom's evidence ready to paste.
- **Before and after:** the estimated cost per session in the 14 days before and after you installed a helper, once there are 5 sessions on each side. It is an estimate, and other changes in your work move it too.

crewroom only reads here. The only commands it runs are `claude plugin list --json`, `claude plugin details <name>` and TokenEconomizer's `te status --json`. It never installs, turns off or configures a plugin, and never runs another plugin's commands that change anything.

## Starting agents (opt-in)

crewroom can also start Claude Code agents for you, answer their permission prompts and stop them. It works with Claude Code only, version 2.1.302 or newer. It is **off** until you turn it on:

```sh
npx crewroom runs on        # shows the change, asks, keeps a backup
npx crewroom runs on --path /path/to/claude   # if claude is not on your PATH
npx crewroom runs off       # turns it off and stops running agents
npx crewroom runs limits --budget 2 --daily 10   # also --max-concurrent N and --turns N
npx crewroom runs stop-all  # stop every agent crewroom started
npx crewroom audit          # what crewroom itself did (--days N, default 7)
npx crewroom open           # reopen the page with its launch key
```

Then the Board has a **Start agent** button. You pick a folder (only ones you've already used Claude Code in), write a prompt, and choose **Your settings**, **Plan only** or **Accept edits**.

What it runs: your own `claude -p` in that folder, with your own settings, CLAUDE.md, hooks and login. The prompt goes on stdin, not the command line. Started agents show up as normal sessions, labelled "started from crewroom", and count towards your usage or bill.

What it never does:
- It never passes bypass, auto or dontAsk mode, `--allowedTools`, `--add-dir`, `--bare`, `--mcp-config` or a system prompt. If your settings default to bypass or auto, it uses Manual instead.
- It never adds allow rules or offers "always allow". Permission prompts from its agents appear in the Inbox with **Allow once** and **Deny**, and no answer in 10 minutes means no.
- It never resumes a session that may still be open elsewhere: follow-ups are offered only after the agent's turn has ended.

**Continuing a session you started elsewhere.** A Claude Code session from your terminal or VS Code can be continued from crewroom, from its Inbox item or its Timeline:
- If crewroom saw the session end, **Continue in crewroom** resumes it in place.
- If it may still be open, **Continue as a copy** works on a copy (`--fork-session`), so the original is never written to. Two processes on one session can lose messages.

crewroom can't answer a prompt that is waiting in your terminal or VS Code. Those belong to that window.

Limits (change them with `runs limits`): 2 agents at once, $5 and 100 steps per turn, $20 a day. These are estimates at API prices. **Stop** sends Ctrl-C, then stops the process after 10 s and kills it after 20 s. **Stop all** is in the header. Closing crewroom stops its agents too.

Every action (start, follow-up, stop, allow, deny, timeout, turning it on or off, and the other CLI writes) is kept in an audit log for a year. The log keeps a prompt's length and a keyed hash, never its text. You can see it under **Actions** in the header or with `npx crewroom audit`.

## Privacy

- Listens on 127.0.0.1 only. Requests with any other Host header are rejected, and hook posts need a token kept in a 0600 file.
- Never reads file contents, or the copies of API requests that Claude Code saves in its transcripts. Tool output is read only to count tests, and is never stored.
- Prompts are kept in full, with secrets hidden first; `.env` paths become `[secret file]`.
- Data lives in `~/.crewroom/` (database mode 0600). Events older than 90 days are removed.
- From `system` records it reads only compaction sizes and Stop-hook times (the hook script's file name, never its command line).
- Bash commands are kept as program and subcommand plus a keyed hash (key in `~/.crewroom/fingerprint-key`, mode 0600), never in full.
- The only files crewroom changes are the ones you approve on the command line: hook settings, allow rules, a sub-agent's `model:` line and `~/.crewroom/config.json`, each with a backup.
- With starting agents on, run actions from the page need a launch key. It comes in the link's `#fragment`, so it is never sent in a request line or logged, and it changes on every start. Pages refuse to be shown in a frame. A run's permission hook uses its own token.
- The Setup view reads only the frontmatter of agent and skill files, never their instructions. MCP servers are kept by name only: their commands, arguments, URLs, headers and `env` values are dropped as soon as they are read.
- No telemetry.

## Development

```sh
git clone https://github.com/akshatchitkara/crewroom && cd crewroom && npm install
npm start            # run from source
npm run verify       # type check + unit tests (synthetic data only)
npm run e2e          # Playwright + axe; first run: npx playwright install chromium
npm run build        # compile to dist/ (what npx runs)
```

Design notes: [spike](docs/spike-0.md), [phase 1](docs/phase-1-plan.md), [phase 2](docs/phase-2-plan.md), [phase 3](docs/phase-3-plan.md), [phase 4](docs/phase-4-plan.md), [phase 5](docs/phase-5-plan.md) (starting agents, Claude Code only; Codex and Copilot deferred), [phase 6](docs/phase-6-plan.md) (the Setup view).

## Credits

Office art: [Kenney](https://www.kenney.nl)'s Roguelike Characters and Roguelike Indoor packs, released under CC0. The licence files are in [web/sprites](web/sprites). Thank you, Kenney.

## Licence

MIT
