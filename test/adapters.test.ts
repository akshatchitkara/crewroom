// Codex CLI and Copilot CLI adapters (experimental), on synthetic records only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromCodexHook } from '../src/adapters/codex/hooks.ts';
import { classifyRollout } from '../src/adapters/codex/index.ts';
import { newCodexContext, parseCodexLine } from '../src/adapters/codex/parse.ts';
import { fromCopilotHook } from '../src/adapters/copilot/hooks.ts';
import { classifyEvents } from '../src/adapters/copilot/index.ts';
import { newCopilotContext, parseCopilotLine } from '../src/adapters/copilot/parse.ts';
import type { CrewEvent } from '../src/core/event.ts';
import { copilotHooksFile, withCrewroom, withoutCrewroom } from '../src/hooks-install.ts';
import { CODEX_HOOK_EVENTS } from '../src/adapters/codex/hooks.ts';
import { COPILOT_HOOK_EVENTS } from '../src/adapters/copilot/hooks.ts';
import { join } from 'node:path';

const SECRET = 'sk-ant-api03-' + 'X'.repeat(40);
const line = (o: object) => JSON.stringify(o);

test('codex: session, prompt, shell call with test counts, usage once, injected context skipped', () => {
  const ctx = newCodexContext('fallback');
  const all: CrewEvent[] = [];
  const feed = (o: object) => {
    const r = parseCodexLine(line(o), ctx);
    all.push(...r.events);
    return r;
  };
  feed({ timestamp: '2026-12-15T10:00:00.000Z', type: 'session_meta', payload: { id: 'S1', session_id: 'S1', cwd: '/work/api', cli_version: '0.200.0', git: { branch: 'main' } } });
  feed({ timestamp: '2026-12-15T10:00:01.000Z', type: 'turn_context', payload: { cwd: '/work/api', model: 'gpt-5.5' } });
  feed({ timestamp: '2026-12-15T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } });
  feed({ timestamp: '2026-12-15T10:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Fix the bug. key ${SECRET}` }] } });
  feed({ timestamp: '2026-12-15T10:00:04.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }), call_id: 'c1' } });
  feed({ timestamp: '2026-12-15T10:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Tests  7 passed | 2 failed (9)' } });
  const usage = { type: 'token_count', info: { total_token_usage: { total_tokens: 1500 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 500, total_tokens: 1500 } } };
  feed({ timestamp: '2026-12-15T10:00:06.000Z', type: 'event_msg', payload: usage });
  feed({ timestamp: '2026-12-15T10:00:07.000Z', type: 'event_msg', payload: usage }); // repeated: counted once
  feed({ timestamp: '2026-12-15T10:00:08.000Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n*** Add File: .env\n*** End Patch' } });
  assert.equal(feed({ timestamp: '2026-12-15T10:00:09.000Z', type: 'brand_new_type', payload: {} }).status, 'unknown');

  const kinds = all.map((e) => e.kind);
  assert.deepEqual(kinds, ['prompt', 'tool.start', 'tool.end', 'usage', 'tool.start']);
  assert.ok(all.every((e) => e.runtime === 'codex' && e.session.id === 'S1'));
  assert.equal(all[0].session.project, '/work/api');
  assert.equal(all[0].session.branch, 'main');
  assert.ok(!all[0].text!.includes(SECRET), 'prompt secret redacted');
  assert.equal(all[1].tool?.name, 'Bash');
  assert.equal(all[1].tool?.summary, 'npm test');
  assert.equal(all[1].tool?.cmd?.head, 'npm test');
  assert.equal(all[2].tool?.cmd?.hash, all[1].tool?.cmd?.hash, 'the result carries the same fingerprint');
  assert.deepEqual(all[2].tests, { passed: 7, failed: 2 });
  assert.deepEqual(all[3].usage, { in: 200, out: 500, cacheRead: 800, cacheWrite: 0 });
  assert.equal(all[3].model, 'gpt-5.5');
  assert.deepEqual(all[4].tool?.files, ['src/app.ts', '[secret file]']);
  assert.ok(!JSON.stringify(all).includes('7 passed |'), 'tool output is never stored');
});

test('codex: a sub-agent thread joins its root session with its role', () => {
  const ctx = newCodexContext('fallback');
  const r = parseCodexLine(line({ timestamp: '2026-12-15T10:00:00.000Z', type: 'session_meta', payload: { id: 'T2', session_id: 'S1', parent_thread_id: 'S1', agent_role: 'explorer', cwd: '/work/api' } }), ctx);
  assert.equal(r.events[0].kind, 'agent.start');
  assert.equal(r.events[0].session.id, 'S1');
  assert.deepEqual(r.events[0].agent, { id: 'T2', type: 'explorer' });
  const brief = parseCodexLine(line({ timestamp: '2026-12-15T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Explore the repo' }] } }), ctx);
  assert.deepEqual(brief.events, [], "a sub-agent's brief is not your prompt");
});

test('codex: rollout file names and hooks', () => {
  const root = join('/h', '.codex', 'sessions');
  const f = classifyRollout(root, join(root, '2026', '12', '15', 'rollout-2026-12-15T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl'));
  assert.equal(f?.fallbackId, '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
  assert.equal(classifyRollout(root, join(root, 'history.jsonl')), undefined);

  const [p] = fromCodexHook({ session_id: 'S1', hook_event_name: 'PermissionRequest', cwd: '/work/api', tool_name: 'Bash', tool_input: { command: 'git push', description: 'Push the branch' } });
  assert.deepEqual(p.needs, { type: 'permission', text: 'Allow Bash: Push the branch?' });
  assert.equal(p.runtime, 'codex');
  assert.equal(fromCodexHook({ session_id: 'S1', hook_event_name: 'Stop' })[0].needs?.type, 'idle');
  assert.equal(fromCodexHook({ session_id: 'S1', hook_event_name: 'SubagentStop', agent_id: 'T2', agent_type: 'explorer' })[0].kind, 'agent.stop');
  assert.deepEqual(fromCodexHook({ session_id: 'S1', hook_event_name: 'PreToolUse' }), []);
});

test('copilot: prompt, tool call with tests, output tokens, shutdown; unknown counted', () => {
  const ctx = newCopilotContext('C1');
  const all: CrewEvent[] = [];
  const feed = (o: object) => {
    const r = parseCopilotLine(line(o), ctx);
    all.push(...r.events);
    return r;
  };
  feed({ type: 'session.start', id: 'e0', timestamp: '2026-12-15T11:00:00.000Z', data: { sessionId: 'C1', context: { cwd: '/work/web', branch: 'dev' } } });
  feed({ type: 'session.model_change', id: 'e1', timestamp: '2026-12-15T11:00:01.000Z', data: { newModel: 'copilot/claude-sonnet-5-5' } });
  feed({ type: 'user.message', id: 'e2', timestamp: '2026-12-15T11:00:02.000Z', data: { content: `Ship it ${SECRET}` } });
  feed({ type: 'tool.execution_start', id: 'e3', timestamp: '2026-12-15T11:00:03.000Z', data: { toolCallId: 't1', toolName: 'bash', arguments: { command: 'npx vitest run', description: 'Run tests' } } });
  feed({ type: 'tool.execution_complete', id: 'e4', timestamp: '2026-12-15T11:00:04.000Z', data: { toolCallId: 't1', success: true, result: { content: 'Tests  3 passed (3)' } } });
  feed({ type: 'assistant.message', id: 'e5', timestamp: '2026-12-15T11:00:05.000Z', data: { content: 'done', outputTokens: 42 } });
  assert.equal(feed({ type: 'subagent.started', id: 'e6', data: {} }).status, 'unknown');
  feed({ type: 'session.shutdown', id: 'e7', timestamp: '2026-12-15T11:00:06.000Z', data: { modelMetrics: {} } });

  assert.deepEqual(all.map((e) => e.kind), ['prompt', 'tool.start', 'tool.end', 'usage', 'session.end']);
  assert.ok(all.every((e) => e.runtime === 'copilot' && e.session.id === 'C1'));
  assert.equal(all[0].session.project, '/work/web');
  assert.ok(!all[0].text!.includes(SECRET));
  assert.equal(all[1].tool?.name, 'Bash');
  assert.equal(all[1].tool?.summary, 'Run tests');
  assert.deepEqual(all[2].tests, { passed: 3, failed: 0 });
  assert.deepEqual(all[3].usage, { in: 0, out: 42, cacheRead: 0, cacheWrite: 0 });
  assert.equal(all[3].model, 'copilot/claude-sonnet-5-5');
});

test('copilot: events file layout and hooks (event name from the URL)', () => {
  const root = join('/h', '.copilot', 'session-state');
  assert.equal(classifyEvents(root, join(root, 'C1', 'events.jsonl'))?.sessionId, 'C1');
  assert.equal(classifyEvents(root, join(root, 'C1', 'other.jsonl')), undefined);
  const [p] = fromCopilotHook({ sessionId: 'C1', cwd: '/work/web', timestamp: 1, toolName: 'bash' }, 'permissionRequest');
  assert.deepEqual(p.needs, { type: 'permission', text: 'Allow bash?' });
  assert.deepEqual(fromCopilotHook({ sessionId: 'C1', notification_type: 'auth_success', message: 'hi' }, 'notification'), []);
  assert.equal(fromCopilotHook({ sessionId: 'C1', agentId: 'A1', agentName: 'reviewer' }, 'subagentStop')[0].kind, 'agent.stop');
});

test('hook files: Codex shares the Claude shape; Copilot gets its own versioned file', () => {
  const codex = withCrewroom({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }, 'curl x # crewroom', CODEX_HOOK_EVENTS);
  assert.deepEqual(Object.keys(codex.hooks).sort(), [...CODEX_HOOK_EVENTS].sort());
  assert.equal(codex.hooks.Stop.length, 2, 'the user hook is kept');
  assert.deepEqual(withoutCrewroom(codex), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } });
  const cop = copilotHooksFile(4870, '$HOME/.crewroom/hook-header', COPILOT_HOOK_EVENTS);
  assert.equal(cop.version, 1);
  assert.match(cop.hooks.permissionRequest[0].bash, /\/api\/hook\/copilot\/permissionRequest \|\| true # crewroom$/);
});
