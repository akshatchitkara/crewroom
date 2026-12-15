# Phase 5 plan: start and steer agents from the console (opt-in)

Status: **approved** by the owner on 15 Dec 2026, with D1 to D11 as recommended. Size: Part A (sections 1 to 10) 6 to 7 days; Part B (sections 11 to 13) 3 to 4 days. Each part ships as its own release.

The original constraints still hold: local only, no new cloud services, never show secrets or `.env` contents. Starting agents was always meant to be "a later, opt-in phase". This is that phase, and it stays **off unless the owner turns it on**.

Part A (sections 1 to 10) is built. Deviations, found while building against Claude Code 2.1.346:
- The CLI's mode is called `manual`, not `default`, so the bypass and auto fallback passes `--permission-mode manual`.
- `--max-turns` works but is not listed in `claude --help`.
- A run is finished on the process's `close` event, not `exit`, because exit can fire before the last output line (the result, with its cost) has been read.
- The Office text list gets the Stop button; the drawing does not.
- The README section from section 13 was written with Part A.

Section 12 (Codex and Copilot, start only) is **deferred** by the owner on 15 Dec 2026: neither CLI is installed on the build machine, so their command lines can't be checked against their own `--help` as this plan requires. It comes back as its own change when needed.

Part B section 11 (continue a session started elsewhere) is built. The copy's new session ID is read from the run's first output line that names one. Building it also found two bugs, fixed in the same change: a follow-up could be started twice when more than one run was listed, and a `hidden` folder field stayed visible in the dialog.

## Goal

From the crewroom page you can start a Claude Code session in a project folder, send it a follow-up, answer its permission prompts, and stop it. crewroom does this by running **your own `claude` command**, with your own settings and login. It never widens what an agent may do, and every action it takes is written to an audit log. A started agent is an ordinary session, so the Board, Timeline, Inbox, Cost and Office show it exactly as they show any other.

## Why this way

The research was done on 15 Dec 2026, from the Claude Code docs (headless mode, CLI reference, permission modes, sessions, hooks, Agent SDK), the Codex CLI non-interactive docs and the Copilot CLI programmatic reference. Sources are listed at the end.

- **`claude -p` already does what we need.** It runs without the terminal UI, takes the prompt on stdin, and with `--output-format stream-json` prints one JSON line per event, ending with a `result` line that holds the session ID and the estimated cost. `--session-id <uuid>` lets crewroom pick the session ID up front, `--resume <id>` sends a follow-up, `--max-budget-usd` and `--max-turns` cap a run, and SIGINT ends the current turn cleanly (SIGTERM leaves it unfinished).
- **Permissions stay the user's own.** With no `--permission-mode`, a `claude -p` run starts in Manual mode (v2.1.302 or later) and uses the allow and deny rules in the user's settings. A call that would prompt is **denied** unless something approves it. One documented way to approve is a `PermissionRequest` hook, and Claude Code has an `http` hook type that posts the request to a URL and reads the answer. crewroom already receives hooks, so this needs no new mechanism.
- **The Agent SDK is not needed.** `@anthropic-ai/claude-agent-sdk` gives the same loop plus a `canUseTool` callback, but it ships its own Claude Code binary as a per-platform package. crewroom has no runtime dependencies today, and spawning the CLI the user already has keeps it that way (D2).
- **Codex and Copilot can follow later.** `codex exec --json` streams JSON lines, runs in a read-only sandbox by default, and resumes with `codex exec resume <id>`. `copilot -p --output-format json` streams JSON lines and denies anything that needs approval unless you pass `--allow-tool`. Both are usable, but crewroom's support for them is still experimental, so they come in Part B (D8).

Two facts from the docs shape the safety rules:
- **Two processes on one session lose messages.** If the same session is resumed in two places at once, both write to one transcript, and messages from one can go missing. `--fork-session` copies the conversation to a new ID instead. So crewroom never resumes a session that may still be open somewhere else (section 11).
- **`claude -p` runs a folder's hooks and MCP servers without the trust dialog.** So crewroom only starts agents in folders where you have already run Claude Code yourself (section 3).

Note from the build machine: `claude` is not on the PATH here (the VS Code extension carries its own copy). crewroom must find the CLI or ask for its path, and say clearly when it can't (section 2).

## Scope

## Part A: start, steer and stop Claude Code sessions

### 1. Switching it on (needs D1)
- **Off by default.** A fresh install, and every install that upgrades, behaves exactly as now. Nothing on the page can start an agent.
- **Turning it on** is a CLI command, like the other writes: `npx crewroom runs on`. It shows the change to `~/.crewroom/config.json` (mode 0600), asks, writes a backup, and prints the limits it will use. `npx crewroom runs off` turns it off again.
- The server reads the setting at start-up. The web server **cannot** turn the feature on or change its limits.
- When it is off, the page shows one line in the header menu: "Starting agents is off. To turn it on, run `npx crewroom runs on`." No empty panels.
- `CREWROOM_NO_RUNS=1` in the environment forces it off, whatever the config says. This is for shared or demo machines.

### 2. Finding the CLI
- crewroom looks for `claude` on the PATH. If it isn't there, `crewroom runs on` asks for the path and stores it as `runs.claudePath`.
- On start-up, crewroom runs `claude --version` once. Below the oldest version this phase is tested with (the one that starts `-p` runs in Manual mode, v2.1.302), the feature stays off and the page says why.
- crewroom never installs or updates Claude Code.

### 3. Starting a new session
- **Where:** a **Start agent** button on the Board (and on each project's row). It opens a small form:
  - **Project folder:** a list of the folders crewroom already knows from your own transcripts. You can't type a free path in phase 5. This keeps out folders whose hooks and MCP servers you have never seen run.
  - **Prompt:** a text box.
  - **Permission mode:** see section 5.
  - **Model:** "your default" (nothing passed) or one of the aliases `sonnet`, `opus`, `haiku`.
  - The budget and turn limits are shown, read-only (section 6).
- **What crewroom runs**, with the folder as the working directory:
  `claude -p --session-id <new uuid> --output-format stream-json --verbose --max-budget-usd <cap> --max-turns <cap> --settings <run settings> [--permission-mode plan|acceptEdits] [--model <alias>]`
- **The prompt goes on stdin**, never on the command line, so other users on the machine can't read it in the process list.
- **It never passes** `--dangerously-skip-permissions`, `--permission-mode bypassPermissions` or `auto`, `--allowedTools`, `--add-dir`, `--bare`, `--mcp-config` or `--system-prompt`. Your CLAUDE.md, hooks, skills, sub-agents and MCP servers load as they do when you type `claude` yourself.
- `--settings` carries **only** the run's permission hook (section 4). It adds nothing to `permissions`.
- crewroom labels the session "started from crewroom" on the Board, Timeline and Office text list, using the session ID it chose.

### 4. Answering permission prompts (needs D3)
- **How it works.** The run's `--settings` adds one `http` `PermissionRequest` hook that posts to `http://127.0.0.1:<port>/api/runs/<run id>/permission`. Its header carries a random token made for that run alone, passed to the child in an environment variable listed in `allowedEnvVars`. It is not the main hook token, so a run can only reach its own address.
- **What you see.** The prompt shows in the Inbox's "Needs you" section like any other, with the tool, the redacted command `head` (phase 4) or file path, and two buttons: **Allow once** and **Deny**. The Office "!" bubble works as now.
- **What crewroom answers.** `allow` or `deny` only. It **never** sends `updatedPermissions` (no "always allow"), and never sends `updatedInput`. A narrow rule can still be added the phase 4 way, with `crewroom allow add` on the command line.
- **No answer means no.** crewroom holds the request open for up to 10 minutes (under the hook's 600-second limit), then answers `deny` with the message "No answer from the person in crewroom". Stopping the run, or closing crewroom, also denies.
- **Your own rules decide first.** Deny rules, allow rules and your other hooks still apply as Claude Code orders them. crewroom only sees what would otherwise have prompted.
- Questions from the agent (`AskUserQuestion`) are not answered in phase 5. In `-p` runs nobody can answer them, so the run carries on without; the Timeline says so.

### 5. Permission modes (needs D4)
- The form offers three choices:
  - **Your settings** (the default): crewroom passes no mode, so your own `defaultMode` applies; with none, `-p` starts in Manual.
  - **Plan only:** `--permission-mode plan`. Reads and planning, no edits.
  - **Accept edits:** `--permission-mode acceptEdits`, labelled "file edits and simple file commands in this folder run without asking".
- **Never bypass.** If your settings set `defaultMode` to `bypassPermissions` or `auto`, "Your settings" passes `--permission-mode manual` instead, and the form says why. crewroom already reads these settings files for its hook checks.
- `dontAsk` is not offered: it would deny everything that prompts, which the Deny button already covers.

### 6. Limits and the stop button (needs D11)
- **Per run:** a budget (`--max-budget-usd`, default $5) and a turn cap (`--max-turns`, default 100). Both are set with `crewroom runs on` or `crewroom runs limits`. The page labels the budget "estimate at API prices; on a subscription this is not your bill".
- **At once:** at most 2 runs going at the same time (default). A third start is refused with a message.
- **Per day:** crewroom refuses new runs once runs it started have spent $20 (estimate) since midnight. It counts from the `result` lines and its own cost figures.
- **Stop:** each running agent has a **Stop** button on the Board, in its Timeline and in the Office text list. Stop sends SIGINT (the turn ends cleanly), then SIGTERM after 10 seconds, then kills the process tree after 20 seconds.
- **Stop all:** one button in the header while any run is going. The same from the terminal: `npx crewroom runs stop-all`, which works even if the page is closed.
- **Kill switch:** `crewroom runs off` stops all runs and turns the feature off.
- **When crewroom stops,** it stops its runs the same way (D9). It never leaves an agent running that nobody can see.

### 7. Steering: follow-ups (needs D6)
- When a run started from crewroom has finished its turn (the process has exited), its Timeline shows a **Send follow-up** box.
- crewroom runs `claude -p --resume <session id>` with the same flags, mode and limits, and the follow-up on stdin.
- The box is disabled while the run is still going, so two processes never write to one session.
- A follow-up is a new run for the limits: it counts towards the 2 at once and the daily cap.

### 8. Security
- **Local only.** The server still listens on 127.0.0.1 and rejects other Host headers. There is no option to listen anywhere else.
- **A launch key for every run action (needs D5).** Today, page writes need the `x-crewroom-ui` header and our own Origin. That stops other websites, but not another user on the same machine, who can also reach 127.0.0.1. So:
  - On start-up, crewroom makes a random launch key and opens the browser at `http://127.0.0.1:4870/#key=<key>`. The page keeps it in `sessionStorage` and sends it as a header. A fragment is never sent to the server or written to logs.
  - `npx crewroom open` prints and opens the link again. It reads the key from a 0600 file in `~/.crewroom/`.
  - Every `/api/runs/*` call from the page needs the launch key **and** the existing header, Host and Origin checks, compared in constant time.
- **No framing.** All pages get `Content-Security-Policy: frame-ancestors 'none'`, so no other page can trick a click onto Start or Allow.
- **Strict input.** The folder must be one from the known list (matched exactly, after resolving links). The model must be one of the listed aliases. The mode must be one of the three. The prompt is text up to 20,000 characters. Anything else is refused with 400 and nothing runs.
- **No shell.** crewroom runs the CLI with an argument list, never through a shell.
- **Child environment.** The run gets your environment as your terminal would, plus the per-run hook token. crewroom adds no keys.

### 9. Audit log
- **Every action crewroom takes** is one row in a new `actions` table in the existing database: time, action (`run.start`, `run.followup`, `run.stop`, `run.stop_all`, `permission.allow`, `permission.deny`, `permission.timeout`, `runs.on`, `runs.off`), run ID, session ID, folder, tool, mode, model, limits, and the result (started, refused and why, exit code, cost).
- Permission rows add the tool name and the redacted command `head` or path. Never the full command.
- The earlier CLI writes (`hooks install`, `allow add`, `agent model`) are logged here too, so there is one place to look.
- **Where it shows:** an "Actions" list in the header menu, newest first, and `npx crewroom audit [--since 7d]` in the terminal.
- Kept for 365 days, longer than events, because it is the record of what crewroom did. It is append-only from the app; there is no delete button.

### 10. How started agents appear
- Nothing new is needed to show them: the run writes a normal transcript, which crewroom already tails. Board, Timeline, Inbox, Cost, cache doctor, loop detector and Office all work on it unchanged.
- The only additions are the "started from crewroom" label, the Stop button, the follow-up box, and the run's limits and spend so far in its Timeline header.
- crewroom reads only the `result` line of the run's output (session ID, cost, turns, errors, denied permissions). The rest of the output is discarded, not stored. Errors from stderr are kept in memory only, redacted, last 20 lines, for the error message on the page.

## Part B: resume from the Inbox, and other tools

### 11. Continue a session you started elsewhere (needs D7)
- An Inbox item keeps its **Copy resume command** button. It gains **Continue in crewroom** only when it is safe:
  - **Session has ended** (crewroom saw its SessionEnd hook): crewroom runs `claude -p --resume <id>` with your follow-up, as in section 7.
  - **Session may still be open** (no SessionEnd seen): the button reads **Continue as a copy** and adds `--fork-session`, so the original is never written to. The new session is labelled "copy of …".
- crewroom **can't answer a prompt waiting in your terminal or VS Code**. Those prompts belong to that process, and the existing hook is a fire-and-forget `curl` by design, so it is not changed. The Inbox says "Answer this in the window where it is running".
- If Claude Code says the session is running in the background, the run is refused and the page shows Claude Code's own message.

### 12. Codex and Copilot, start only (needs D8)
- Behind the same switch, and marked **experimental**, like their adapters.
- **Codex:** `codex exec --json` in the chosen folder, prompt on stdin, in Codex's default read-only sandbox, or `--sandbox workspace-write` if you pick "Allow edits in this folder". Never `danger-full-access`, never `--approve-for-me`. Follow-ups use `codex exec resume <id>`.
- **Copilot:** `copilot -p --output-format json` with no `--allow-tool`, `--allow-all-tools`, `--yolo` or `--assisted-approval`. Anything that needs approval is denied, as Copilot does by default.
- **No prompt answering** for these two in phase 5. Their non-interactive modes deny by default, which is the safe side.
- Stop, limits (at once and per day; Copilot has no dollar figure, so only the turn and time caps apply) and the audit log work the same.
- Each command line is checked against the tool's own `--help` before it ships, as in phase 3.

### 13. Documentation
- A README section "Starting agents (opt-in)" that says: what it runs, what it never passes, how to turn it on and off, the limits, and that started agents use your own login and count towards your usage or bill.

## Privacy and safety
- **Prompts you type** are not stored by crewroom. They go to `claude` on stdin and end up in Claude Code's own transcript, which crewroom reads as now: in full, with secrets hidden first, kept 90 days. The audit log keeps only the prompt's length and a keyed hash (the phase 4 key), so two identical prompts can be matched on this machine and nowhere else.
- **Secrets:** the redaction that already runs on every stored prompt and path also runs on the folder name, command `head`, permission details and stderr lines before they are stored or shown. `.env` paths still become `[secret file]`.
- **No new data leaves the machine.** The only network traffic is what your own `claude` makes, exactly as when you run it yourself.
- **No new dependency** (if D2 is approved as recommended).
- **Permissions are never widened.** No bypass, no auto, no allow rules added by the server, no "always allow". The only writes to settings remain the phase 4 CLI commands.

## Tests
- **No real tokens, ever, in tests or CI.** Every test uses a fake CLI.
- **Fake `claude`:** a small Node script under `test/fixtures/`. It records its arguments and stdin to a file, writes a synthetic transcript into a temporary `CLAUDE_CONFIG_DIR`, makes the `http` permission hook call described in its `--settings`, waits for the answer, and prints stream-json lines and a `result`. Scripted modes cover: a quick run, a long run, a run that asks for permission, a run that goes over budget, a run that crashes, and a run that ignores SIGINT.
- Tests point crewroom at it with `runs.claudePath` in a temporary `CREWROOM_HOME`. The same for fake `codex` and `copilot` in Part B.
- **Unit tests:** the argument list for each form choice (and that the banned flags never appear for any input); the bypass and auto `defaultMode` fallback; input checks (folder not in the list, path tricks, bad model, too-long prompt); launch key, Host, Origin and header checks on every run endpoint; per-run hook tokens (a run can't answer another run's prompt); limits (third run refused, daily cap); stop escalation (SIGINT, SIGTERM, kill) with a fake clock; the 10-minute permission timeout; audit rows for every action; the prompt never appearing in argv, the audit log or the stored output.
- **Playwright and axe:** with the feature off, no Start button and the "turn it on" line; with it on, start a run, see it on the Board and in the Office, answer Allow once and Deny from the Inbox, send a follow-up, Stop and Stop all, and see the Actions list. Keyboard only, axe clean, as for the other views.
- **Manual check before release:** one real run on the owner's machine, with a $0.50 budget, in a scratch folder.

## Acceptance criteria
1. A fresh install shows no way to start an agent. `crewroom runs on` shows the change, asks, backs up, and after a restart the Start button appears. `runs off` and `CREWROOM_NO_RUNS=1` each remove it and stop any runs.
2. Starting a run in a known folder runs the fake CLI with exactly the expected arguments, the prompt on stdin, and the new session appears on the Board and in the Office within 2 seconds of its first transcript line, labelled "started from crewroom".
3. For every combination of form inputs, the argument list never contains a bypass, auto, allow-tools, add-dir, bare, MCP-config or system-prompt flag. With `defaultMode: bypassPermissions` in settings, `--permission-mode manual` is passed.
4. A permission prompt from a run shows in "Needs you". Allow once answers `allow` with no `updatedPermissions`; Deny answers `deny`; no answer for 10 minutes (fake clock) answers `deny`. A request with another run's token, or none, gets 401.
5. A run endpoint called without the launch key, with a wrong Origin, without the UI header, or with a wrong Host is refused, and nothing is started. The page cannot be framed.
6. A folder not in the known list, a path with `..` or a link out of the list, an unknown model or mode, or an over-long prompt is refused with 400.
7. A third run at once is refused; a run past the daily cap is refused. Stop ends the fake run with SIGINT; a fake run that ignores it is ended by SIGTERM, then killed. Stop all and `crewroom runs stop-all` end every run. Closing crewroom ends them too.
8. A follow-up is offered only after the run's process has exited, and runs `--resume` with the same session ID.
9. Every action in criteria 1 to 8 has one audit row with the right fields. No prompt text, full command or secret appears in the audit log, the API, the page or the database (the secret test is repeated).
10. Part B: "Continue in crewroom" resumes in place only after a SessionEnd; otherwise it forks, and the original transcript is unchanged. Codex and Copilot runs use only the flags in section 12, and Stop, limits and audit work for them.
11. All gates are green, and CI passes on macOS, Linux and Windows (stop escalation tested on Windows with its own process-tree kill).

## Decisions needed from the owner
- **D1.** The feature is off by default and turned on only by `npx crewroom runs on`, which writes `~/.crewroom/config.json` after showing the change and asking. The page can never turn it on. *Recommended: yes.*
- **D2.** crewroom spawns the user's own `claude` CLI (`claude -p` with stream-json output). The other option is the Claude Agent SDK, which would be crewroom's **first runtime dependency** and ships its own Claude Code binary per platform. *Recommended: spawn the CLI; no new dependency.*
- **D3.** Permission prompts from runs crewroom started are answered from the Inbox (Allow once or Deny), through a per-run `http` `PermissionRequest` hook passed in `--settings`. No answer within 10 minutes means deny; there is never an "always allow". The other option is to answer nothing and pass `--permission-prompts none`, so anything that would prompt is denied. *Recommended: answer from the Inbox as described.*
- **D4.** Three permission choices: your settings, Plan only, Accept edits. Never bypass or auto; if your own settings default to either, crewroom passes `default` instead. *Recommended: yes.*
- **D5.** A launch key in the browser link's fragment is required, on top of today's checks, for every run action, and pages refuse to be framed. *Recommended: yes. Today's checks stop other websites but not another user on the same machine.*
- **D6.** Follow-ups are new `claude -p --resume` runs, offered only after the previous run has exited. The other option is keeping one process open and writing follow-ups to its stdin (`--input-format stream-json`), which allows mid-turn steering but is more to build and test. *Recommended: resume after exit.*
- **D7.** "Continue in crewroom" for sessions started elsewhere: in place only after crewroom saw the session end, otherwise as a copy with `--fork-session`. crewroom does not answer prompts waiting in your terminal or VS Code. *Recommended: yes, in Part B.*
- **D8.** Codex and Copilot get start-only support in Part B, experimental, in their default safe modes, with no prompt answering. *Recommended: yes. Drop it if Part B needs to shrink.*
- **D9.** Runs stop when crewroom stops. The other option is leaving them running in the background. *Recommended: stop them, so no agent runs where nobody can see it.*
- **D10.** The team builder, moved to phase 5 by phase 4's D4, moves again to **phase 6** with its own plan. *Recommended: yes. This phase is already large, and the team builder writes agent files, which is a different risk.*
- **D11.** Default limits: 2 runs at once, $5 and 100 turns per run, $20 a day across all runs crewroom starts, all changeable from the CLI only. *Recommended: yes.*

## Not in phase 5
- Answering prompts or questions in sessions crewroom did not start (terminal, VS Code, desktop app).
- Typing a free folder path, or starting agents in folders you have never used Claude Code in.
- Mid-turn steering through stdin, and changing a running agent's mode or model.
- Any bypass, auto or `dontAsk` mode, any `--allowedTools`, any "always allow" from the page.
- Starting sub-agents directly, agent teams, worktree creation, or scheduled and repeating runs.
- Listening on anything but 127.0.0.1, remote access, phone access or sharing a run.
- The Agent SDK, the Codex SDK or app server, or Copilot's ACP server mode.
- Prompt answering for Codex and Copilot.
- The team builder (phase 6 if D10 is approved).
- An MCP server that agents can query (still needs its own decision, as in phase 4).

## Sources (checked 15 Dec 2026)
- Claude Code, "Run Claude Code programmatically" (headless mode, `-p`, stream-json, permissions in `-p` runs, SIGINT and SIGTERM, `--permission-prompts none`): https://code.claude.com/docs/en/headless
- Claude Code CLI reference (`--session-id`, `--resume`, `--fork-session`, `--input-format`, `--max-budget-usd`, `--max-turns`, `--settings`, `--permission-mode`, `--permission-prompt-tool`): https://code.claude.com/docs/en/cli-reference
- Claude Code permission modes (modes, `-p` starts in Manual from v2.1.302, `disableBypassPermissionsMode`): https://code.claude.com/docs/en/permission-modes
- Claude Code sessions (two processes on one session lose messages; `--fork-session`; resuming running background sessions; permission mode on resume): https://code.claude.com/docs/en/sessions
- Claude Code hooks (`http` hook type, `allowedEnvVars`, 600-second default timeout, `PermissionRequest` decision fields, use in `-p` runs): https://code.claude.com/docs/en/hooks
- Claude Agent SDK, TypeScript (`@anthropic-ai/claude-agent-sdk`, bundled binary, `canUseTool`, streaming input): https://code.claude.com/docs/en/agent-sdk/typescript
- Codex CLI non-interactive mode (`codex exec`, `--json`, sandbox modes, `exec resume`): https://learn.chatgpt.com/docs/non-interactive-mode
- GitHub Copilot CLI programmatic reference (`-p`, `--output-format json`, `--allow-tool`, denied by default): https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference
