# Phase 6 plan: the Setup view

Status: **approved** by the owner on 15 Dec 2026, D1 to D8 as recommended. Size: about 3 to 4 days, shipped as one release.

This replaces the first phase 6 draft (the "team builder"). The owner asked on 15 Dec 2026 whether the team builder would really help, and then asked for a setup check that works *with* plugins such as Anthropic's and TokenEconomizer instead of repeating them. The review found:
- most of the team builder's writing features (tool-list suggestions, templates, Office desks) would add little or repeat what Claude Code's `/agents` already does;
- recommending a setup from the code is already done by Anthropic's `claude-code-setup` plugin;
- cutting unused tools is already done, better, by TokenEconomizer (UC Berkeley and Microsoft Research);
- what nobody else has is crewroom's **evidence**: every session, sub-agent, tool call, skill call and estimated dollar, across all projects, from before any helper was installed.

So phase 6 is a **read-only view of your Claude Code setup, with the evidence next to it**. crewroom looks, measures and explains, and gives you the command to run. It does not drive other plugins.

The original constraints still hold: local only, no new cloud services, never show secrets or `.env` contents.

## Goal

For each project, one **Setup** tab answers four questions:
1. **What is installed?** Plugins, skills, agents and MCP servers, and where each comes from.
2. **What does it cost before I type anything?** The tokens each one adds to every session.
3. **What do I actually use?** 30 days of skill calls, MCP tool calls and agent runs.
4. **Are my helpers working?** For helper plugins such as TokenEconomizer: whether they are on, what they did, and the estimated cost per session before and after you installed them.

## What crewroom can read (checked on 15 Dec 2026, Claude Code 2.1.346)

- **`claude plugin list --json`** lists installed plugins with `id`, `version`, `scope`, `enabled`, `projectEnabled`, `installedAt`, `lastUpdated` and `mcpServers`. It runs locally and makes no model calls. The `mcpServers` field holds commands, arguments and sometimes `env`, so crewroom must drop it except for the server names (D3).
- **`claude plugin details <name>`** prints each plugin's skills, agents, hooks and MCP servers, and a **projected token cost**: "Always-on: ~848 tok added to every session", plus always-on and on-invoke cost for each component. It is text only (no `--json`), so crewroom parses it carefully and shows "unknown" if the format changes.
- **TokenEconomizer's `te status --json`** returns `config`, `microskills`, `toolprune`, `loopguard`, `ledger` (savings and its own overhead), `warnings` and the repository it maps to. `te status` makes no model calls. crewroom finds `te` the way TokenEconomizer's own status skill does: `$TOKENECONOMIZER_HOME/bin/te`, else `~/.tokeneconomizer/bin/te`.
- **Transcripts crewroom already reads**: Skill calls are stored with the skill name (`summarise` in `parse.ts`), MCP calls carry their `mcp__<server>__<tool>` name, and sub-agent runs carry their role. **No new data needs to be stored** for the usage numbers.
- **Agent and skill files**: `.claude/agents/*.md`, `~/.claude/agents/*.md`, `.claude/skills/*/SKILL.md` and `~/.claude/skills/*/SKILL.md`. Only the frontmatter is needed (D2).
- **The renamed-file bug**: `agentFileFor` in `src/app.ts` looks for `<role>.md`, but Claude Code matches agents by the frontmatter `name`. A file `review.md` with `name: code-reviewer` is missed by the existing cheaper-model suggestion today.

What crewroom **cannot** know offline: the size of an MCP server's tool list when that server is not part of a plugin. It shows "not known: run `/context` in Claude Code to see it" rather than guessing.

## Scope

### 1. Inventory (needs D1, D2, D3)
- **Plugins** from `claude plugin list --json`: name, version, user or project scope, on or off for this project, install date. Uses the same `claude` path as phase 5 (`claudePath` in the runs config, else `PATH`). If `claude` can't be found, the panel says so in one line and the rest of the tab still works.
- **Skills**: each plugin's skills from `plugin details`, plus your own and the project's skill folders, by name and description (redacted, as prompts are).
- **Agents**: project and user agent files, matched by `name`, with model, tool list (or "all tools"), and **yes or no** for `permissionMode`, `hooks`, `mcpServers` and `memory`. Built-in or plugin agents seen in transcripts are listed by name only.
- **MCP servers**: names and where they are configured (plugin, user, project). Never their command, arguments, URL, headers or `env`.
- Read on request and cached by file time and plugin version for 10 minutes. Nothing new goes in the database.

### 2. What it costs every session
- For each plugin: the "always-on" tokens from `plugin details`.
- For your own skills and agents: description length ÷ 4, labelled "estimate".
- A total at the top: "About N tokens are added to every session in this project before you type anything", with the biggest five listed.
- MCP servers outside plugins: "not known" with the `/context` pointer.

### 3. What you actually use (30 days)
- For each skill, agent and MCP server: how many sessions used it and when it was last used.
- A **"Not used in 30 days"** list, sorted by every-session cost, so the most expensive unused items come first. Example: "atlassian (plugin): about 1,900 tokens every session, not used in 30 days in this project."
- "Used" counts Claude's Skill calls and slash commands you typed, where the transcript records them. The note says which kinds were counted.
- Each item shows the command to turn it off, for you to copy: `claude plugin disable <name>` (or the project-scope form), or the file path for your own skills and agents. crewroom does not run it.

### 4. Helpers panel (needs D4)
A short, fixed list of helper plugins that crewroom recognises. Each shows only what the helper itself reports.
- **TokenEconomizer**: on or off, each mechanism's setting (micro-skills, tool pruning, loop guard), facts learned, tools proposed or applied, savings and overhead from its own ledger, and its warnings. When it maps this project under another folder (as happens when a session starts in a parent folder), crewroom says so in plain words.
  - Pointers: "Tool pruning is only proposing here. To review it: `/tokeneconomizer:toolprune`", or "It has seen no sessions in this project yet."
  - crewroom never runs `te toolprune apply`, `te config set` or any other command that writes.
- **claude-code-setup** (Anthropic): when installed, a pointer: "Ask Claude Code to review this project's setup: `/claude-code-setup:claude-automation-recommender`", with a one-line summary of this tab's evidence to paste with it.
- **claude-md-management** (Anthropic): when installed, a pointer to `/claude-md-management:claude-md-improver`.
- A helper that isn't installed is not advertised. The panel lists only what you have.

### 5. Before and after (needs D5)
- For each helper plugin with an install date, the project's **estimated cost per session** (median) for the 14 days before and the 14 days after, and the number of sessions on each side.
- Shown only with at least 5 sessions on each side. Otherwise: "Not enough sessions yet to compare."
- Always labelled: "Estimate at API prices. Other changes in your work also move this number; it does not prove the plugin caused the change."
- The helper's own reported savings (TokenEconomizer's ledger) are shown next to it, marked as the helper's own figure.

### 6. Agent file checks and the renamed-file fix
- Read-only checks, shown as text, never colour alone:
  - missing `name` or `description`;
  - two agent files with the same `name` in one folder;
  - a user agent hidden by a project agent with the same name;
  - unknown field names, with the likely intended one (`permission_mode` → `permissionMode`). Claude Code ignores unknown fields without saying anything;
  - `permissionMode`, `hooks` or `mcpServers` on a plugin agent, which Claude Code ignores.
- `agentFileFor` matches by `name`, so the existing cheaper-model suggestion finds renamed files. The existing `crewroom agent model` command uses the same matching.

### 7. The Setup tab and the CLI
- A **Setup** tab with the same project picker as the Board, and the panels in the order above. Keyboard and screen-reader friendly, and axe clean, like the other tabs.
- No empty panels: a machine with no plugins, agents or helpers sees one line per missing part.
- `crewroom setup [--project <path>]` prints the same report as text. It is read-only.
- The page never writes anything. Every action is a command to copy.

### 8. Docs
- A README section "Your Claude Code setup": what crewroom reads, what it never reads or writes, and how the estimates are made.

## Privacy and safety
- **Never read or shown:** agent and skill body text, hook commands, MCP commands, arguments, URLs, headers and `env` values, and the content of other plugins' state files. Descriptions are redacted like prompts.
- **Commands crewroom runs:** only `claude plugin list --json`, `claude plugin details <name>` and `te status --json`. All are read-only and local, with a 10-second timeout and no shell. Output is cut to the fields listed in this plan before it reaches the page.
- **Nothing new is stored** in the database. No new audit actions are needed, because there are no new writes.
- **No new dependency. No model calls.**
- **crewroom never changes another plugin's settings** and never installs, enables or disables a plugin. It shows the command, and Claude Code's own prompts and trust rules apply when you run it.

## Tests
- **No real tokens, ever, in tests or CI.**
- **The fake `claude`** (`test/fixtures/fake-claude.mjs`) answers `plugin list --json` and `plugin details <name>` from fixture files, including one with a changed format and one that fails.
- **A fake `te`** returns fixture JSON, including TokenEconomizer mapping the project under a parent folder.
- **Unit tests:**
  - the `plugin details` parser: normal output, a missing cost line, and an unknown format, which gives "unknown";
  - that MCP `env`, arguments and commands, agent bodies and hook commands never reach the API. The secret test is repeated with a fake key in each place;
  - the frontmatter reader: CRLF, lists, quoted values, nested blocks skipped, broken frontmatter;
  - matching agents by `name`, and each check in section 6;
  - usage counts and the "not used" list sorted by cost;
  - the before and after rule: 4 sessions on one side gives none; 5 on each side gives a comparison with the right medians;
  - only read-only commands are ever run. The fake `te` fails the test if it gets anything but `status --json`.
- **Playwright and axe:** the Setup tab with nothing installed, with plugins, helpers and checks, with `claude` missing, and keyboard only.

## Acceptance criteria
1. With fixtures, the Setup tab lists plugins, skills, agents and MCP servers for the chosen project, with scope and on or off.
2. The every-session total matches the sum of the fixture's always-on costs plus the description estimates.
3. A plugin skill or MCP server with no use in 30 days appears in "Not used in 30 days", sorted by cost, with the right `claude plugin disable` command.
4. The TokenEconomizer panel shows its settings, facts, proposals and warnings from `te status --json`, and the parent-folder note when the fixture maps the project elsewhere. No write command is ever run.
5. Before and after appears only with at least 5 sessions on each side, with the label in section 5.
6. A file `review.md` with `name: code-reviewer` gets the cheaper-model suggestion. Each check in section 6 shows for a file that breaks it, and not for one that doesn't.
7. No MCP `env` value, argument, command, URL, header, agent body or hook command appears in the API, the page, the database or the logs.
8. With `claude` or `te` missing or failing, the tab still loads and says what is missing in one line.
9. `crewroom setup` prints the same facts as the tab.
10. All gates are green, and CI passes on macOS, Linux and Windows.

## Decisions needed from the owner
- **D1.** crewroom runs `claude plugin list --json` and `claude plugin details <name>` to learn about plugins. The other option is reading `~/.claude/plugins/installed_plugins.json` directly, which is not documented and may change. *Recommended: the commands. They are Claude Code's own supported output and include the token cost.*
- **D2.** crewroom reads the frontmatter of agent and skill files (name, description, model, tools, and yes or no for mode, hooks, MCP servers and memory), never the body. *Recommended: yes.*
- **D3.** MCP servers are shown by name and where they are configured only. Their command, arguments, URL, headers and `env` are dropped as soon as they are read. *Recommended: yes. Those fields often hold keys.*
- **D4.** Helper plugins are a fixed list in crewroom's code (TokenEconomizer, claude-code-setup, claude-md-management to start). For each one, crewroom runs only its read-only status command, or none, and shows only what it reports. It never runs their write commands or changes their settings. *Recommended: yes. Adding a helper later is a small, reviewed change.*
- **D5.** Before and after is shown only with at least 5 sessions on each side, over 14 days, and always labelled as an estimate that doesn't prove the cause. *Recommended: yes.*
- **D6.** The only writes in phase 6 are the existing `crewroom agent model` command, now matched by `name`. Every other action is a command for you to copy. *Recommended: yes.*
- **D7.** The "ask Claude Code to review my setup" step is a command to copy, not a button that starts a paid crewroom run. *Recommended: a command now. A button that uses phase 5 runs can be its own small change later, if you want it.*
- **D8.** The parts of the first draft that are dropped stay dropped (listed below), not deferred to a later phase. *Recommended: yes. Bring one back only if the Setup view's evidence shows a need.*

## Not in phase 6
- Installing, enabling, disabling or configuring any plugin from crewroom.
- Running any helper's write commands (for example `te toolprune apply`, `te config set`).
- crewroom's own tool-list suggestions (TokenEconomizer does this).
- Agent templates, creating agents, and drag and drop in the Office (dropped from the first draft; Claude Code's `/agents` creates agents).
- The "wider or narrower" write rule, `agent tools`, `agent mode`, `agent remove` and `agent restore` (no longer needed without those writes).
- A button that starts a paid review run (D7).
- Agent teams, an MCP server that agents can query, and Codex or Copilot start support.

## Sources (checked 15 Dec 2026)
- Claude Code 2.1.346 on this Mac: `claude plugin --help`, `claude plugin list --help`, `claude plugin list --json` (fields listed above), `claude plugin details superpowers` (component inventory and projected token cost).
- Claude Code, "Create custom subagents" (frontmatter fields, unknown fields ignored, scopes and precedence, matching by `name`, plugin agents ignoring `hooks`/`mcpServers`/`permissionMode`): https://code.claude.com/docs/en/sub-agents
- TokenEconomizer README (micro-skills, tool pruning, loop guard, measured savings, state kept in `~/.tokeneconomizer`) and `te --help`, `te status --help` (`--json`, "no model calls"), from the installed copy in `~/.claude/vendor/TokenEconomizer`. Project page: https://tokeneconomizer.github.io
- Anthropic plugins installed here: `claude-code-setup` (`claude-automation-recommender`), `claude-md-management` (`claude-md-improver`).
- crewroom code read on 15 Dec 2026: `src/adapters/claude-code/parse.ts` (Skill name kept in the tool summary, MCP tool names), `src/runs.ts` (`claudePath`, `findOnPath`, `command`), `src/app.ts` (`agentFileFor`), `src/agent-file.ts`, `src/core/repeats.ts` (`roleModels`).
- Earlier plans: [phase 4](phase-4-plan.md) (D4, D5, the MCP server idea), [phase 5](phase-5-plan.md) (D10).

## Notes from building it (15 Dec 2026)
- **Typed slash commands are now stored as prompts holding just `/name`** (for example `/deliver`), with their arguments dropped. Before, crewroom skipped them when reading transcripts, so a skill you only ever type would have shown as "not used". Hook-installed sessions already stored them as prompts.
- `claude plugin details` prints thousands with a comma (`~2,522 tok`); the parser handles it.
- Plugins whose always-on cost is 0 (Claude Code's built-in ones) are left out of "Not used in 30 days".
- Checked on the owner's Multicloud project: about 10,900 tokens are added to every session; three plugins not used in 30 days account for about 3,250 of them.
