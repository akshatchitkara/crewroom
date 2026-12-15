# Phase 4 plan: help agents waste fewer tokens

Status: **approved** by the owner on 15 Dec 2026, with D1 to D5 as recommended. Size: Part A (sections 1 to 10) 5 to 6 days; Part B (sections 11 to 14) 4 to 5 days. Each part ships as its own release.

The features come from the research report of 15 Dec 2026, which ranked 14 ideas. All of them are here except an MCP server that agents could query, which needs its own decision (see "Not in phase 4").

## Goal

crewroom points at the places where agents spend tokens for nothing, in dollars, across every session and sub-agent, while the work is still going on. It suggests a fix for each one, and nothing is ever changed without asking first. Everything is worked out from data crewroom already reads, so **no model tokens are spent**.

## Why these features

The research was done on 15 Dec 2026, using Claude Code's costs, prompt-caching, hooks and permissions docs, plus the observability tools that already exist. Claude Code's own `/usage` and `/context` cover only the main conversation in one terminal; `/usage` leaves sub-agents out. The other tools I checked mostly show usage totals. crewroom's opening is:

- **all sessions and sub-agents, live**;
- **with 90 days of history**;
- **turning each finding into a suggested fix**.

Most of the money is in the prompt cache. A cold rebuild bills the whole context at 1.25× the input price (5-minute cache) or 2× (1-hour cache), while a warm read costs 0.025× to 0.1×. On Opus 5.5, a 200k-token context costs about $1.00 to rebuild cold and about $0.04 to read warm.

## Scope

## Part A: the money signals

### 1. Data (needs D1 and D2)
- **Compaction records.** Read Claude Code's `system` records of subtype `compact_boundary`: trigger (auto or manual), tokens before and after, and duration. They become a new event kind, `compact`. They are metadata only; the summary text is never read.
- **Hook summaries.** Also read `stop_hook_summary` records (hook names, times, whether a hook blocked), for section 10. Metadata only.
- **Command fingerprint for Bash.** Each Bash call gets two new fields:
  - `head`: the program and its subcommand, e.g. `npm run test`, `git status`, `pytest`. It is worked out from the redacted command by a fixed rule: the program name, plus the first non-flag word for programs known to have subcommands (npm, pnpm, yarn, git, cargo, go, make, uv, poetry, docker, gh).
  - `hash`: an HMAC of the redacted full command, using a random key kept in `~/.crewroom/` (mode 0600). Two runs of the same command get the same hash on this machine, but a hash can't be matched against a list of guessed commands anywhere else.

  The full command is still not stored; the description stays the visible summary. Codex and Copilot get the same two fields from their shell tools.

### 2. Cache doctor
- **What counts as a cold rebuild.** It is a request where the cache write is at least half of the context sent and the cache read is under 20% of it. The first request of a session or sub-agent is labelled *start-up*, not a miss.
- **Likely cause**, picked from the data and always labelled "likely":
  1. idle longer than the cache lasts (5 minutes, or 1 hour when the session's writes were 1-hour);
  2. model switched;
  3. right after a compaction;
  4. Claude Code version changed;
  5. otherwise unknown.
- **Cost of a miss**: the cost of the cache write, minus what a warm read of the same tokens would have cost, using crewroom's checked price table. A model without a known price shows tokens only.
- **Where it shows:**
  - **Cost tab, "Cache" panel**: per session and sub-agent, the hit rate, the number of misses, the dollars lost to misses, and the top causes. It has the same range buttons as the rest of the tab.
  - **Board**: a badge "cache cold ×N" on sessions with three or more misses in the last hour.
  - **Timeline**: one line per miss, e.g. "Cache rebuilt: 182k tokens, ≈$0.91 (likely: idle 14 min, cache lasts 5 min)".
- **Advice only**: "don't switch model mid-task", "compact before a break", and "if you often step away for more than 5 minutes, the 1-hour cache may be cheaper". The doc's setting names (`promptCacheTtl`, `subagentPromptCacheTtl`) are shown as text. crewroom does not change settings in this phase.
- Claude Code only. Codex and Copilot sessions say "cache details not available for this tool".

### 3. Warm-cache countdown on items waiting for you
- Each Inbox item for a Claude Code session shows "Cache warm for about 3 more minutes". Once the time is up, it reads "Cache has gone cold: answering now re-reads about 180k tokens (≈$0.90)".
- The time left is worked out from the last request's time, plus 5 minutes or 1 hour depending on the cache length its writes used. The context size comes from that request; the dollars come from the price table.
- In the Office, the "!" bubble turns amber when under one minute is left. The text list says the same, so the colour is never the only signal.
- It updates every 15 seconds, and the screen-reader announcement is not repeated on each tick.

### 4. Loop detector
- **What counts as a loop** (per agent, not per session):
  - the same command hash fails 3 times in a row with no other tool calls in between, or
  - 3 test runs in a row end with the same pass and fail counts, all with failures.
- **Where it shows**: a "looping" badge on the Board and in the Office text list, and a Timeline line, e.g. "Same command failed 3 times in a row (npm run test)". A new **"Worth a look"** section in the Inbox sits below "Needs you" and has the copy-resume button.
- **It clears itself** when the agent runs a different command, the counts change, or a prompt arrives. The "Worth a look" item also has a **Mute** button, for this session only, for deliberate failing-test-first work.
- **UI only.** A hook that would tell the agent itself is left for later and would be opt-in.

### 5. Suggested allow rules for prompts you keep seeing (needs D3)
- **What triggers a suggestion**: the same Bash command `head` asked for permission at least 5 times in 7 days, in at least 2 sessions. The command comes from the permission hook's `tool_input.command`, reduced to its `head`. The suggestion appears as a card in "Worth a look", e.g. "`npm run test` asked 14× in 7 days, 3 sessions".
- **The rule it suggests** is always `Bash(<head> *)`, e.g. `Bash(npm run test *)`. It has to pass all of these checks:
  - the `head` has a program and a subcommand, or is a single-purpose program on a short list (pytest, tsc, eslint, prettier, jest, vitest);
  - there is never a `*` before the subcommand, and never a bare `Bash(*)` or `Bash(git *)`;
  - it is never suggested for these programs: rm, mv, cp, dd, chmod, chown, sudo, su, curl, wget, ssh, scp, rsync, kill, pkill, eval, sh, bash, zsh, node -e, python -c;
  - it is never suggested for these subcommands: `git push`, `git reset`, `git clean`, `git checkout`, `npm publish`, `docker run`, `gh repo`, `gh release`;
  - nothing is suggested if a matching rule is already in the user, project or local settings. crewroom already reads these files to check its hooks.
- **Scope choice**: local (`.claude/settings.local.json`, the default), project, or user.
- **How it is applied (D3)**: the card shows the exact change and a "Copy command" button for `npx crewroom allow add 'Bash(npm run test *)' --scope local`. That command, like `hooks install`, shows the diff, asks, and writes a backup. The web server never writes a settings file.
- `npx crewroom allow remove <rule>` undoes it the same way.

### 6. Context gauge (small, uses the same data)
- **Board**: a "Context" column showing the last request's context as a % of the model's window. The window size is taken from the model table; an unknown model shows tokens only.
- **Timeline**: compaction markers, e.g. "Auto-compacted: 262k → 31k tokens".
- **Board**: a badge "compacted 3×" with the advice "a fresh session may be cheaper".

### 7. Idle burn detector
- **What it flags:** a session whose agents keep spending (usage events) while no prompt has arrived for 10 minutes and nothing is waiting for you. Claude Code's costs page lists the usual reasons: `/loop` and scheduled tasks, background-command check-ins, idle compaction, and messages from other sessions.
- **Where it shows:** a Board badge "spending while you're away: $X/h" and a "Worth a look" item. The advice names the documented setting for each reason (for example `idleCompaction`), as text only.

### 8. Edit conflict warnings
- **What it flags:** two agents (lead or sub-agent, any session, any tool) edit the same file in the **same folder** within 10 minutes. Worktrees have different folders, so they never count. The phase 1 plan already listed this.
- **Where it shows:** a Board and Office badge "2 agents editing src/x.ts", a Timeline line on both agents, and a "Worth a look" item. UI only: a hook that warns the agent itself is left for later, opt-in.

### 9. Session start-up baseline
- **What it shows:** per project, the tokens loaded on each session's first request (system prompt, tools, CLAUDE.md, memory, MCP servers), taken from that request's cache write. It is drawn as a trend over 90 days in the Cost tab.
- **What it flags:** a jump of 20% or more against the project's 14-day median: "Start-up context grew from 38k to 52k tokens on 12 Dec; it is paid on every request of every session and sub-agent". The advice points to moving sections of CLAUDE.md into skills or path rules (Anthropic's target is under 200 lines). crewroom does not open CLAUDE.md (see "Not in phase 4").

### 10. Hook health
- **What it shows:** a panel in the Cost tab with each hook's runs, median and slowest (p95) time, how often it blocks, and how often a block is followed by a retry of the same tool. The data comes from hook events crewroom already has, plus the summaries from section 1.
- **What it flags:** hooks slower than 1 second at p95, or that block more than 20% of runs, with the advice "a clearer block message, or a rule in CLAUDE.md, may save turns".

## Part B: where agents repeat work

### 11. Files agents keep re-reading
- **What it shows:** a per-project "Hot files" panel, reached from the Timeline: files read 5 times or more across turns, sub-agents or sessions in 7 days, and Grep or Glob patterns repeated as often. Each row opens the Timeline at those reads.
- **Advice only:** a one-line pointer in CLAUDE.md, a path rule, a skill, or a code-intelligence plugin. crewroom writes nothing; the person writes the pointer.
- **No token figure per file:** crewroom never stores how big a result was, so the panel shows counts, not tokens. A re-read straight after an edit of the same file is not counted.

### 12. Sub-agent overlap
- **What it shows:** in a session's view, the files and search patterns each sub-agent touched, with overlap highlighted: "Explore #1 and Explore #2 read the same 14 files".
- **Advice only:** one explorer instead of several, or pass findings on. Each new sub-agent misses the parent's cache, so the overlap is paid in full.

### 13. Sub-agent model right-sizing (needs D5)
- **What it shows:** in the Cost tab, per agent role over 30 days: the model it ran on, tokens, spend, and its tool mix, e.g. "Explore: 92% Read, Grep and Glob; ran on Opus 5.5 for $41; on Sonnet 5.5 the same tokens would cost about $21". The figure uses crewroom's checked price table, and is labelled an estimate, since quality may differ.
- **Applying it (D5):** a "Copy command" button for `npx crewroom agent model <role> <model> --scope project|user`. Like `hooks install`, the command finds `.claude/agents/<role>.md`, shows the diff to its `model:` line, asks, and writes a backup. It is offered only for roles that have an agent file; built-in roles get advice only.

### 14. Prompt to outcome
- **What it shows:** a "Prompts" list in the Timeline. For each of your prompts: the turns, tokens, dollars and files it led to, the test result at the end, and whether you corrected it within 2 minutes.
- **No model reads your prompts:** the list is counts only, worked out from data crewroom already has. Unlike `/insights`, it spends no tokens.

## Privacy and safety
- No tool output, file contents, prompt summaries or full commands are stored. The only new fields are the `head` (redacted, worked out by a fixed rule) and a keyed hash.
- Every write to settings goes through the CLI, which shows the diff, asks first and writes a backup. Nothing is applied automatically.
- No LLM calls. No hook runs on every tool call.
- The only file crewroom edits for these features is an agent file's `model:` line, and only through the CLI after asking (D5).
- Retention stays at 90 days.

## Acceptance criteria
1. On synthetic transcripts with a 10-minute gap before a request, the Timeline shows a cache miss with "likely: idle" and the right dollar figure (checked by hand against the price table). The Cost panel totals match the sum of the misses.
2. A sub-agent's misses are counted and shown separately from the lead's.
3. An Inbox item shows the countdown. It switches to the "gone cold" text after the cache time has passed, tested with a fake clock.
4. Three failures in a row of the same command show "looping" within 2 seconds of the third result. A different command clears it. Mute hides it for that session only.
5. Five permission prompts for `npm run test` in 2 sessions produce one suggestion card with `Bash(npm run test *)`. The same for `rm -rf` or `git push` produces none. A rule already present produces none.
6. `crewroom allow add` shows the diff, asks, writes a backup, and adds exactly one rule. `allow remove` puts the file back.
7. Compaction records show as markers. The secret test is repeated: no command text, compaction summary or secret appears in the API, the page or the database.
8. Machines without these signals look the same as now: no empty panels, no errors. Codex and Copilot sessions are unaffected apart from the new fields.
9. With synthetic data: idle spending for 10 minutes shows the idle badge (fake clock); two agents editing one file in one folder show a conflict, and in two worktrees they don't; a 25% jump in start-up tokens is flagged; a hook blocking 3 of 10 runs is flagged.
10. Part B, with synthetic data: a file read 5 times shows in Hot files and a read right after an edit is not counted; two sub-agents reading the same files show the overlap; the right-sizing figure matches the price table by hand; `crewroom agent model` shows the diff, asks, backs up and changes only the `model:` line; the Prompts list totals match the Timeline.
11. All gates are green, and CI passes on macOS, Linux and Windows.

## Decisions needed from the owner
- **D1.** Read `system` records for compactions and hook summaries, metadata only. *Recommended: yes.*
- **D2.** Store a Bash command `head` and a keyed hash, as described in section 1. *Recommended: yes.*
- **D3.** Allow rules are applied through a copyable CLI command, so the web server stays read-only. The other option is an "Apply" button in the UI, which would make the server write files. *Recommended: the CLI command.*
- **D4.** The team builder was planned for phase 4 and moves to **phase 5**. *Recommended: yes. These features use only data crewroom already has, while the team builder is a bigger change that writes files.*
- **D5.** Model changes for sub-agents are applied through a copyable `crewroom agent model` command that edits only the `model:` line of an agent file, after showing the diff and asking. *Recommended: yes. It is the first time crewroom edits an agent file; the team builder (phase 5) would use the same safe-write path.*

## Not in phase 4
- Team builder (phase 5 if D4 is approved).
- Hooks that tell the agent about loops or edit conflicts. Later, and opt-in.
- Reading the size of CLAUDE.md or agent files. That needs a separate decision.
- An MCP server that agents can query (tools such as `who_is_editing(path)` and `recent_failures`). It would give the model data from other sessions, so it needs a separate decision; the research ranked it last.
- Starting or stopping agents. That would be a later opt-in phase.

## Part A acceptance (15 Dec 2026)
| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Cache miss after an idle gap, with cause and the right dollars; panel totals match | Met | Unit "cache: a cold rebuild…" ($0.8736 checked by hand); e2e timeline line "≈$0.60 (likely: idle 6 min…)" and Cost panel "2 cache rebuilds" |
| 2 | Sub-agent misses separate from the lead's | Met | Unit "cache walk: sub-agent misses are kept apart…" |
| 3 | Inbox countdown, then "gone cold" | Met | Unit (fake clock: 1-hour TTL, re-read $1.60); e2e "Cache warm for about N more min" |
| 4 | Loop within 2 s; a different command clears it; Mute per session | Met | Unit loop tests; e2e "May be stuck" and Mute |
| 5 | One suggestion for 5 prompts in 2 sessions; none for rm or git push; none if already allowed | Met | Unit and e2e (rm -rf prompts produce no card) |
| 6 | `allow add` diff, ask, backup, one rule; `allow remove` restores | Met | Unit on the settings edit; manual run in a scratch folder (broad and destructive rules refused) |
| 7 | Compaction markers; no command text, summary or secret stored | Met | Unit parse test (summary and hook command line absent); e2e page check |
| 8 | No signals: no empty panels, no errors; other tools unaffected | Met | Earlier e2e unchanged; cache figures limited to Claude Code |
| 9 | Idle burn, conflicts (not across worktrees), start-up jump, blocking hook | Met | Unit tests for each |
| 11 | Gates green; CI on 3 OSes | Local green; CI after push | `tsc`, 47 unit, 19 e2e |

**Changes from the plan, decided while building:**
- "Fails 3 times in a row" counts consecutive runs of Bash: reads and searches in between don't reset it, a different command does. With the stricter reading ("no other tool calls in between") the detector almost never fired.
- "Claude Code version changed" is not a likely cause yet. crewroom doesn't record the version per request; such misses show as "cause unknown".
- On real local data (7 days): 84 rebuilds, about $86 of extra spend, mostly from idle gaps; two slow hooks; no false loop or conflict flags.
- Fixed on the way: an empty slot on the Cost tab printed the word "null".

## Part B acceptance (15 Dec 2026)
| # | Criterion | Result | Evidence |
|---|---|---|---|
| 10 | Hot files (a read after an edit not counted); overlap shown; right-sizing figure matches the price table; `agent model` diff, ask, backup, only the `model:` line; prompt totals match | Met | Unit tests in `test/repeats.test.ts` (Opus vs Sonnet 5.5 figures checked by hand); e2e "phase 4 part B"; manual `agent model` run in a scratch folder (path-like names and odd model values refused) |
| 11 | Gates green; CI on 3 OSes | Local green; CI after push | `tsc`, 52 unit, 20 e2e |

**Decided while building:** a prompt's requests include those of the sub-agents it started, because that is what the prompt cost.
