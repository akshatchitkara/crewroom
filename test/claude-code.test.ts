import assert from 'node:assert/strict';
import { sep } from 'node:path';
import { test } from 'node:test';
import { classify } from '../src/adapters/claude-code/files.ts';
import { fromHook } from '../src/adapters/claude-code/hooks.ts';
import { newContext, parseLine } from '../src/adapters/claude-code/parse.ts';
import { parseTestCounts } from '../src/adapters/claude-code/tests.ts';
import { State } from '../src/core/state.ts';
import { Store } from '../src/core/store.ts';

const line = (o: object) => JSON.stringify(o);
const common = { sessionId: 's1', cwd: '/work/app', gitBranch: 'main', timestamp: '2026-12-15T04:00:00.000Z', version: '2.1.346' };

test('request bodies and bookkeeping records are ignored, never parsed into events', () => {
  const ctx = newContext('s1', null);
  for (const type of ['api-request', 'api-request-blob', 'data-flow-records', 'file-history-snapshot']) {
    const r = parseLine(line({ type, message: { content: 'secret prompt body' } }), ctx);
    assert.equal(r.status, 'ignored');
    assert.equal(r.events.length, 0);
  }
});

test('unknown record types are counted, not fatal; bad JSON is reported', () => {
  const ctx = newContext('s1', null);
  assert.equal(parseLine(line({ type: 'brand-new-thing' }), ctx).status, 'unknown');
  assert.equal(parseLine('{"type":"assistant", oops', ctx).status, 'bad');
});

test('usage is counted once per API message even when split across records', () => {
  const ctx = newContext('s1', null);
  const msg = { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } };
  const a = parseLine(line({ ...common, type: 'assistant', uuid: 'u1', requestId: 'r1', message: { ...msg, content: [{ type: 'text', text: 'hi' }] } }), ctx);
  const b = parseLine(line({ ...common, type: 'assistant', uuid: 'u2', requestId: 'r1', message: { ...msg, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run unit tests' } }] } }), ctx);
  const usage = [...a.events, ...b.events].filter((e) => e.kind === 'usage');
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0].usage, { in: 10, out: 5, cacheRead: 100, cacheWrite: 7, cacheWrite1h: 0 });
  const start = b.events.find((e) => e.kind === 'tool.start')!;
  assert.equal(start.tool?.summary, 'Run unit tests');
  assert.equal(start.session.project, '/work/app');
  assert.equal(start.session.branch, 'main');
});

test('tool results pair with their call and carry test counts; output is not kept', () => {
  const ctx = newContext('s1', null);
  parseLine(line({ ...common, type: 'assistant', uuid: 'u1', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npx vitest run' } }] } }), ctx);
  const r = parseLine(line({ ...common, type: 'user', uuid: 'u2', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: ' Tests  41 passed | 2 failed (43)\n' }] } }), ctx);
  const end = r.events[0];
  assert.equal(end.kind, 'tool.end');
  assert.equal(end.tool?.name, 'Bash');
  assert.deepEqual(end.tests, { passed: 41, failed: 2 });
  assert.ok(!JSON.stringify(end).includes('Tests  41'));
});

test('typed prompts are kept in full (redacted); harness messages and sub-agent briefs are not prompts', () => {
  const ctx = newContext('s1', null);
  const p = parseLine(line({ ...common, type: 'user', uuid: 'u1', promptId: 'p1', message: { content: 'fix the login bug, key sk-ant-' + 'z'.repeat(30) } }), ctx);
  assert.equal(p.events[0].kind, 'prompt');
  assert.match(p.events[0].text!, /^fix the login bug, key \[hidden\]$/);
  assert.equal(parseLine(line({ ...common, type: 'user', uuid: 'u2', isMeta: true, message: { content: 'meta' } }), ctx).events.length, 0);
  // A typed slash command is kept as just "/name" (phase 6 counts it as a use); its arguments are dropped.
  const slash = parseLine(line({ ...common, type: 'user', uuid: 'u3', promptId: 'p3', message: { content: '<command-message>deliver</command-message>\n<command-name>/deliver</command-name>\n<command-args>ship it with key sk-ant-' + 'z'.repeat(30) + '</command-args>' } }), ctx);
  assert.deepEqual(slash.events.map((e) => [e.kind, e.text]), [['prompt', '/deliver']]);
  assert.equal(parseLine(line({ ...common, type: 'user', uuid: 'u5', message: { content: '<local-command-stdout>done</local-command-stdout>' } }), ctx).events.length, 0);
  const sub = newContext('s1', { id: 'a1', type: 'engineer' });
  assert.equal(parseLine(line({ ...common, type: 'user', uuid: 'u4', agentId: 'a1', message: { content: 'brief from lead' } }), sub).events.length, 0);
});

test('AskUserQuestion raises a needs_input event', () => {
  const ctx = newContext('s1', null);
  const r = parseLine(line({ ...common, type: 'assistant', uuid: 'u1', message: { id: 'm', content: [{ type: 'tool_use', id: 't9', name: 'AskUserQuestion', input: { questions: [{ question: 'Which name?' }] } }] } }), ctx);
  const needs = r.events.find((e) => e.kind === 'needs_input');
  assert.deepEqual(needs?.needs, { type: 'question', text: 'Which name?' });
});

test('hook runs are read from transcripts, including blocked ones', () => {
  const ctx = newContext('s1', null);
  const r = parseLine(line({ ...common, type: 'attachment', uuid: 'u1', attachment: { type: 'hook_success', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Bash', exitCode: 2, durationMs: 40, stdout: 'not kept' } }), ctx);
  assert.deepEqual(r.events[0].hook, { event: 'PostToolUse', name: 'PostToolUse:Bash', exitCode: 2, ms: 40, blocked: true });
  assert.ok(!JSON.stringify(r.events[0]).includes('not kept'));
});

test('secret file paths never appear in tool events', () => {
  const ctx = newContext('s1', null);
  const r = parseLine(line({ ...common, type: 'assistant', uuid: 'u1', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/work/app/.env' } }] } }), ctx);
  assert.equal(r.events[0].tool?.summary, '[secret file]');
  assert.deepEqual(r.events[0].tool?.files, ['[secret file]']);
});

test('file layout: main sessions and sub-agents', () => {
  const root = `${sep}h${sep}projects`;
  assert.deepEqual(classify(root, `${root}${sep}-work-app${sep}s1.jsonl`), { path: `${root}${sep}-work-app${sep}s1.jsonl`, sessionId: 's1' });
  assert.equal(classify(root, `${root}${sep}-work-app${sep}s1${sep}subagents${sep}agent-abc.jsonl`)?.agentId, 'abc');
  assert.equal(classify(root, `${root}${sep}-work-app${sep}s1${sep}subagents${sep}agent-abc.meta.json`), undefined);
  assert.equal(classify(root, `${sep}elsewhere${sep}x.jsonl`), undefined);
});

test('hook and transcript copies of the same tool call and prompt are stored once', () => {
  const store = new Store(':memory:');
  const ctx = newContext('s1', null);
  const fromTranscript = [
    ...parseLine(line({ ...common, type: 'assistant', uuid: 'u1', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }] } }), ctx).events,
    ...parseLine(line({ ...common, type: 'user', uuid: 'u2', promptId: 'p1', message: { content: 'hello' } }), ctx).events,
  ];
  const fromHooks = [
    ...fromHook({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: '/a' } }),
    ...fromHook({ session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'hello', prompt_id: 'p1' }),
  ];
  const applied = [...fromHooks, ...fromTranscript].filter((e) => store.insert(e));
  assert.equal(applied.length, 2);
});

test('hooks: sub-agent attribution, notifications and malformed payloads', () => {
  const [e] = fromHook({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't2', agent_id: 'a1', agent_type: 'tester', tool_input: { file_path: '/x' } });
  assert.deepEqual(e.agent, { id: 'a1', type: 'tester' });
  const [n] = fromHook({ session_id: 's1', hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' });
  assert.equal(n.needs?.type, 'permission');
  assert.equal(fromHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' })[0].needs?.type, 'permission');
  assert.equal(fromHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'x' })[0].needs?.type, 'idle');
  assert.equal(fromHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'x' })[0].needs?.type, 'question');
  assert.deepEqual(fromHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'auth_success', message: 'Signed in' }), []);
  const [pr] = fromHook({ session_id: 's1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'git push', description: 'Push the branch' } });
  assert.deepEqual(pr.needs, { type: 'permission', text: 'Allow Bash: Push the branch?' });
  assert.deepEqual(fromHook(null), []);
  assert.deepEqual(fromHook({ hook_event_name: 'PreToolUse' }), []);
});

test('test counts from common runners', () => {
  assert.deepEqual(parseTestCounts('Tests:       1 failed, 12 passed, 13 total'), { passed: 12, failed: 1 });
  assert.deepEqual(parseTestCounts('# tests 5\n# pass 5\n# fail 0'), { passed: 5, failed: 0 });
  assert.deepEqual(parseTestCounts('  18 passed (4.2s)'), { passed: 18, failed: 0 });
  assert.equal(parseTestCounts('nothing to see'), undefined);
});

test('status: waiting when the lead needs input, cleared by the next activity', () => {
  const state = new State();
  const now = Date.parse('2026-12-15T04:00:05.000Z');
  for (const e of fromHook({ session_id: 's1', hook_event_name: 'Notification', message: 'needs permission' })) state.apply({ ...e, ts: '2026-12-15T04:00:00.000Z' });
  assert.equal(state.snapshot(now)[0].status, 'waiting');
  for (const e of fromHook({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1' })) state.apply({ ...e, ts: '2026-12-15T04:00:01.000Z' });
  assert.equal(state.snapshot(now)[0].status, 'working');
});

test('hooks: two different permission prompts in the same millisecond are both kept; the same one twice is one', async (t) => {
  const { fromHook } = await import('../src/adapters/claude-code/hooks.ts');
  t.mock.timers.enable({ apis: ['Date'], now: 1_765_800_000_000 }); // every event gets the same timestamp
  const ask = (command: string) => fromHook({ session_id: 'S', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command } })[0];
  const a = ask('npm run lint');
  const b = ask('npm run test');
  const again = ask('npm run lint');
  assert.equal(a.ts, b.ts);
  assert.notEqual(a.id, b.id);
  assert.equal(a.id, again.id);
});
