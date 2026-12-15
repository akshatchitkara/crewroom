import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentInfo, classify } from '../src/adapters/claude-code/files.ts';
import { looksLikeTestRun } from '../src/adapters/claude-code/tests.ts';
import { committed, newTail, readNew } from '../src/adapters/claude-code/tail.ts';
import { costReport } from '../src/core/cost.ts';
import type { CrewEvent } from '../src/core/event.ts';
import { estimateUsd } from '../src/core/prices.ts';
import { State } from '../src/core/state.ts';
import { Store } from '../src/core/store.ts';
import { HOOK_EVENTS, hasCrewroom, hookCommand, PLUGIN_ID, pluginEnabled, pluginHooksJson, withCrewroom, withoutCrewroom } from '../src/hooks-install.ts';
import { readFileSync } from 'node:fs';

const tmp = () => mkdtempSync(join(tmpdir(), 'crewroom-test-'));
const ev = (o: Partial<CrewEvent> & { id: string; kind: CrewEvent['kind'] }): CrewEvent => ({ v: 1, ts: '2026-12-15T04:00:00.000Z', runtime: 'claude-code', source: 'transcript', session: { id: 's1', project: '/work/app' }, agent: null, ...o });

test('store: duplicates ignored, offsets kept, old events pruned', () => {
  const store = new Store(join(tmp(), 'db', 'crewroom.db'));
  assert.equal(store.insert(ev({ id: 'a', kind: 'prompt', text: 'hi' })), true);
  assert.equal(store.insert(ev({ id: 'a', kind: 'prompt', text: 'hi' })), false);
  store.setOffset('/f.jsonl', 120);
  assert.equal(store.getOffset('/f.jsonl'), 120);
  assert.equal(store.getOffset('/other.jsonl'), undefined);
  store.insert(ev({ id: 'old', kind: 'prompt', ts: '2000-01-01T00:00:00.000Z' }));
  assert.equal(store.prune(90), 1);
  assert.deepEqual(store.timeline('s1', null).map((e) => e.id), ['a']);
  store.close();
});

test('prices: matches Claude Code for Opus 5.5 with 5-minute and 1-hour cache writes', () => {
  // Per-model totals taken from a real cost-state; Claude Code reported 95.693 USD.
  const usd = estimateUsd('claude-opus-5-5', { in: 7387, out: 1051653, cacheRead: 190890159, cacheWrite: 6540030, cacheWrite1h: 1250854 })!;
  assert.ok(Math.abs(usd - 95.693) < 0.05, `got ${usd}`);
  assert.equal(estimateUsd('some-future-model', { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 }), undefined);
});

test('cost: scaled to what Claude Code reported, unreported sessions flagged as estimates', () => {
  const u = (id: string, session: string, agent: CrewEvent['agent'], out: number) =>
    ev({ id, kind: 'usage', session: { id: session, project: `/work/${session}` }, agent, model: 'claude-opus-5-5', usage: { in: 0, out, cacheRead: 0, cacheWrite: 0 } });
  const usage = [u('1', 's1', null, 1_000_000), u('2', 's1', { id: 'a1', type: 'tester' }, 1_000_000), u('3', 's2', null, 500_000)];
  // s1 is estimated at 40 USD (2M output x 20); Claude Code reported 44 plus 0.3 of Haiku with no transcript usage.
  const latestCost = [ev({ id: 'c1', kind: 'cost', session: { id: 's1', project: '/work/s1' }, costUsd: 44.3, costByModel: { 'claude-opus-5-5': 44, 'claude-haiku-5-5': 0.3 } })];
  const r = costReport({ since: null, usage, latestCost, sessionUsage: usage, project: () => undefined });
  const row = (rows: { key: string; usd: number; estimated: boolean }[], key: string) => rows.find((x) => x.key === key)!;
  assert.ok(Math.abs(row(r.byProject, '/work/s1').usd - 44.3) < 1e-9);
  assert.equal(row(r.byProject, '/work/s1').estimated, false);
  assert.ok(Math.abs(row(r.byProject, '/work/s2').usd - 10) < 1e-9);
  assert.equal(row(r.byProject, '/work/s2').estimated, true);
  assert.ok(Math.abs(row(r.byAgent, 'tester').usd - 22) < 1e-9);
  assert.ok(Math.abs(row(r.byModel, 'claude-haiku-5-5').usd - 0.3) < 1e-9);
  assert.ok(Math.abs(r.totalUsd - 54.3) < 1e-9);
});

test('hooks install: idempotent, other hooks untouched, removable', () => {
  const mine = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard.sh' }] }], Notification: [{ hooks: [{ type: 'command', command: 'say done' }] }] }, model: 'opus' };
  const cmd = hookCommand(4870, '$HOME/.crewroom/hook-header');
  assert.match(cmd, /-m 0\.3/);
  assert.match(cmd, /\|\| true # crewroom$/);
  const once = withCrewroom(mine, cmd);
  const twice = withCrewroom(once, cmd);
  assert.deepEqual(twice, once);
  for (const e of HOOK_EVENTS) assert.ok(JSON.stringify(once.hooks[e]).includes('# crewroom'), e);
  assert.equal(once.hooks.PreToolUse.length, 1, 'tool calls are not hooked');
  assert.equal(once.hooks.Notification[0].hooks[0].command, 'say done');
  assert.ok(hasCrewroom(once));
  assert.deepEqual(withoutCrewroom(once), mine);
  assert.deepEqual(withoutCrewroom({}), {});
});

test('tail: resumes from a saved offset; a UTF-8 character split across chunks survives', async () => {
  const root = join(tmp(), 'projects');
  const dir = join(root, '-work-app');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 's1.jsonl');
  const prompt = (uuid: string, text: string) => JSON.stringify({ type: 'user', uuid, promptId: uuid, sessionId: 's1', cwd: '/work/app', timestamp: '2026-12-15T04:00:00.000Z', message: { content: text } }) + '\n';
  // Pad so the emoji straddles the 1 MiB read boundary.
  const pad = 'x'.repeat((1 << 20) - 120);
  writeFileSync(path, prompt('p1', `${pad} café 🚀 done`));
  const f = classify(root, path)!;
  const seen: CrewEvent[] = [];
  const t = await newTail(f);
  await readNew(t, (e) => seen.push(e));
  assert.equal(seen.length, 1);
  assert.ok(seen[0].text!.endsWith('café 🚀 done'));
  const resumeAt = committed(t);

  appendFileSync(path, prompt('p2', 'second'));
  const t2 = await newTail(f, resumeAt);
  const later: CrewEvent[] = [];
  await readNew(t2, (e) => later.push(e));
  assert.deepEqual(later.map((e) => e.text), ['second']);

  // A half-written line is not parsed and not committed.
  appendFileSync(path, '{"type":"user","uuid":"p3"');
  await readNew(t2, (e) => later.push(e));
  assert.equal(later.length, 1);
  assert.ok(committed(t2) < t2.offset);
});

test('sub-agent meta: role and finished flag', async () => {
  const root = join(tmp(), 'projects');
  const dir = join(root, '-work-app', 's1', 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agent-abc.jsonl'), '');
  writeFileSync(join(dir, 'agent-abc.meta.json'), JSON.stringify({ agentType: 'tester', description: 'run e2e', finished: true }));
  const info = await agentInfo(classify(root, join(dir, 'agent-abc.jsonl'))!);
  assert.deepEqual(info.agent, { id: 'abc', type: 'tester', description: 'run e2e' });
  assert.equal(info.finished, true);
});

test('state: a finished agent ends, then resumes on new activity; ended session resumes on a prompt', () => {
  const state = new State();
  const now = Date.parse('2026-12-15T04:00:10.000Z');
  const agent = { id: 'a1', type: 'tester' };
  state.apply(ev({ id: '1', kind: 'tool.start', agent, tool: { name: 'Bash' }, ts: '2026-12-15T04:00:00.000Z' }));
  state.apply(ev({ id: '2', kind: 'agent.stop', agent, ts: '2026-12-15T04:00:01.000Z' }));
  assert.equal(state.snapshot(now)[0].agents[0].status, 'ended');
  state.apply(ev({ id: '3', kind: 'tool.start', agent, tool: { name: 'Read' }, ts: '2026-12-15T04:00:02.000Z' }));
  assert.equal(state.snapshot(now)[0].agents[0].status, 'working');
  state.apply(ev({ id: '4', kind: 'session.end', ts: '2026-12-15T04:00:03.000Z' }));
  assert.equal(state.snapshot(now)[0].leadStatus, 'ended');
  state.apply(ev({ id: '5', kind: 'prompt', text: 'again', ts: '2026-12-15T04:00:04.000Z' }));
  assert.equal(state.snapshot(now)[0].leadStatus, 'working');
});

test('test runs are recognised by command, documents are not', () => {
  for (const c of ['npm test', 'npx vitest run', 'npm run e2e', 'npm run verify', 'pytest -q', 'cat /tmp/e2e-result.txt']) assert.ok(looksLikeTestRun(c), c);
  for (const c of ['cat docs/MASTER.md', 'git status', 'ls -la']) assert.ok(!looksLikeTestRun(c), c);
});

test('plugin: hooks.json matches the installer, and the plugin is detected when enabled', () => {
  const file = JSON.parse(readFileSync(new URL('../plugins/crewroom-hooks/hooks/hooks.json', import.meta.url), 'utf8'));
  assert.deepEqual(file, pluginHooksJson(), 'plugins/crewroom-hooks/hooks/hooks.json is stale: regenerate it from pluginHooksJson()');
  assert.deepEqual(Object.keys(file.hooks), [...HOOK_EVENTS]);
  const market = JSON.parse(readFileSync(new URL('../.claude-plugin/marketplace.json', import.meta.url), 'utf8'));
  assert.equal(`${market.plugins[0].name}@${market.name}`, PLUGIN_ID);
  assert.equal(pluginEnabled({ enabledPlugins: { [PLUGIN_ID]: true } }), true);
  assert.equal(pluginEnabled({ enabledPlugins: { [PLUGIN_ID]: false } }), false);
  assert.equal(pluginEnabled({}), false);
});
