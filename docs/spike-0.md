# Spike 0: findings (15 Dec 2026)

Goal: prove that transcripts and hooks give us what the console needs, and that a pixel office can be drawn from it.

## 1. Transcripts (history and near-live)

The parser ran on 1,101 local transcript files written by Claude Code versions 1.0 and 2.1.322 to 2.1.346 (8 versions), in 39 s.

| Check | Result |
|---|---|
| Record types not understood | 0 in every 2.x version (1 `teleported-from` record in 1.0) |
| Bad JSON lines | 10 in about 300,000 (partial writes; skipped) |
| Tool calls matched to results | 48,994 calls, 48,984 results, 4 results with no matching call |
| Sub-agent files with a role (`agentType` in `.meta.json`) | 1,082 of 1,082 |
| Hook runs found in transcripts | Yes, including blocked ones (`PostToolUse (blocked)` 75 times) |
| Usage | Repeated on each record of one API message: counted once per message id |
| Cost (`cost-state`) | Most main sessions have it; sub-agents do not. Live sessions may not have written it yet, so the UI says "not reported yet". |

What transcripts cannot tell us: that Claude is waiting for a permission decision, and that a session has ended.

The records to never read for content are the request bodies (`api-request`, `api-request-blob`) and the data-flow records (`data-flow-records`). They are on an ignore list and tested.

## 2. Hooks (live)

A headless run of Claude Code 2.1.346 with crewroom hooks passed in by `--settings` (global settings untouched) fired SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, SubagentStart, SubagentStop, Stop and SessionEnd.

- Tool hooks carry `tool_use_id`, `agent_id`, `agent_type`, `model` and `duration_ms`. `agent_id` matches the sub-agent transcript file name, so the two sources join cleanly.
- Prompts carry `prompt_id`, matching `promptId` in the transcript. A tool call or prompt seen from both sources is stored once (tested).
- Not yet seen: Notification and PermissionRequest (headless mode with pre-allowed tools never asks). They need an interactive test in phase 1.

**Cost of a hook.** On this Mac under load (load average about 40), one hook run cost 470 ms as a Node script and about 100 ms as `curl`, because starting Node alone took 340 ms. Decision for phase 1:

- the hook is one `curl` command, not a Node script
- only events that transcripts lack are hooked: Notification, PermissionRequest, SubagentStart, SubagentStop, SessionEnd and UserPromptSubmit. No per-tool-call hooks by default, so normal tool calls pay nothing.

## 3. Office

Plain Canvas 2D at 320×180, scaled ×3, draws the room and 11 animated characters with no visible cost. PixiJS is not needed for now.

The office runs on real sessions: the lead plus sub-agents with their real roles, a raised hand when waiting, typing, terminal and test colours, and coffee when idle. `?demo` shows it without a server.

## 4. Server

Bound to 127.0.0.1. A request with the wrong Host header gets 421 (DNS rebinding blocked). A hook post without the token gets 401. The token file is 0600 in `~/.crewroom/`.

## Carried into phase 1

1. Read the sub-agent `.meta.json` `finished` flag live, so finished agents leave their desks. Today agents from hours ago still sit idle.
2. Count tests only when the command looks like a test run. One false match was seen: a `Read` of a document that quoted test output.
3. Test Notification and PermissionRequest in an interactive session.
4. Store events in SQLite (`node:sqlite`, built in) instead of memory, and import full history on demand.
5. Show one room per project, holding its sessions, instead of one room per session.
6. Swap the code-drawn characters for a CC0 sprite pack.
