// Phase 4: token-saving signals, on synthetic events only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newContext, parseLine } from '../src/adapters/claude-code/parse.ts';
import type { CrewEvent } from '../src/core/event.ts';
import { allowRuleFor, commandHead, fingerprint, isNarrowRule } from '../src/core/fingerprint.ts';
import { allowSuggestions, CACHE_1H, CACHE_5M, classifyRequest, covered, hookHealth, missCostUsd, startupBaseline, walkCache } from '../src/core/insights.ts';
import { State } from '../src/core/state.ts';
import { withAllowRule, withoutAllowRule } from '../src/hooks-install.ts';

const T0 = Date.parse('2026-12-15T10:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
let n = 0;
function ev(kind: CrewEvent['kind'], min: number, extra: Partial<CrewEvent> = {}, session = 'S1', agent: string | null = null): CrewEvent {
  return { v: 1, id: `e${n++}`, ts: at(min), runtime: 'claude-code', source: 'transcript', kind, session: { id: session, project: '/work/app' }, agent: agent ? { id: agent, type: 'tester' } : null, ...extra };
}
const usage = (min: number, u: Partial<NonNullable<CrewEvent['usage']>>, extra: Partial<CrewEvent> = {}, session = 'S1', agent: string | null = null) =>
  ev('usage', min, { model: 'claude-opus-5-5', usage: { in: 0, out: 100, cacheRead: 0, cacheWrite: 0, ...u }, ...extra }, session, agent);
const bash = (min: number, ok: boolean, command: string, useId: string, agent: string | null = null) => [
  ev('tool.start', min, { tool: { name: 'Bash', useId, cmd: fingerprint(command) } }, 'S1', agent),
  ev('tool.end', min, { tool: { name: 'Bash', useId, ok, cmd: fingerprint(command) } }, 'S1', agent),
];

test('fingerprint: program and subcommand only; same command, same hash; no command text kept', () => {
  assert.equal(commandHead('cd app && npm run test -- --watch'), 'npm run test');
  assert.equal(commandHead('FOO=1 pytest -x tests/'), 'pytest');
  assert.equal(commandHead('git -C repo status --short'), 'git repo');
  assert.equal(commandHead('git status'), 'git status');
  assert.equal(commandHead('npx vitest run'), 'npx vitest');
  assert.equal(commandHead('python -m pytest -q'), 'python -m pytest');
  const a = fingerprint('npm test -- --grep "token=abc123"')!;
  assert.equal(a.hash, fingerprint('npm  test -- --grep "token=abc123"')!.hash, 'whitespace does not change the hash');
  assert.notEqual(a.hash, fingerprint('npm test')!.hash);
  assert.ok(!JSON.stringify(a).includes('abc123'));
  assert.match(a.hash, /^[0-9a-f]{16}$/);
});

test('allow rules: narrow ones only; destructive and broad never', () => {
  assert.equal(allowRuleFor('npm run test'), 'Bash(npm run test *)');
  assert.equal(allowRuleFor('pytest'), 'Bash(pytest *)');
  for (const head of ['rm', 'git push', 'git', 'npx vitest', 'curl', 'docker run', 'sudo apt', 'node -e', 'npm publish', 'find', 'cat'])
    assert.equal(allowRuleFor(head), undefined, head);
  assert.ok(isNarrowRule('Bash(npm run test *)'));
  assert.ok(!isNarrowRule('Bash(git *)'));
  assert.ok(!isNarrowRule('Bash(*)'));
  assert.ok(!isNarrowRule('Bash(npm run test; rm -rf / *)'));
  assert.ok(covered('npm run test', ['Bash(npm run *)']));
  assert.ok(covered('npm run test', ['Bash(npm run test:*)']));
  assert.ok(!covered('npm run test', ['Bash(npm run lint *)', 'Read(*)']));
});

test('cache: a cold rebuild after an idle gap is a miss with the right dollar figure', () => {
  const u = { in: 10, out: 0, cacheRead: 0, cacheWrite: 182_000 };
  // Opus 5.5: 182k × $4 × 1.25 − 182k × $0.20 (a warm read) = $0.91 − $0.0364
  assert.equal(missCostUsd('claude-opus-5-5', u)!.toFixed(4), '0.8736');
  assert.equal(missCostUsd('gpt-5.5', u), undefined);
  const c = classifyRequest({ ts: at(0), model: 'claude-opus-5-5', ttlMs: CACHE_5M }, at(10), 'claude-opus-5-5', u, false);
  assert.equal(c.kind, 'miss');
  assert.equal(c.kind === 'miss' && c.cause, 'idle');
  assert.equal(classifyRequest(undefined, at(0), 'claude-opus-5-5', u, false).kind, 'start');
  assert.equal(classifyRequest({ ts: at(0), ttlMs: CACHE_5M }, at(1), 'claude-opus-5-5', { in: 10, out: 0, cacheRead: 180_000, cacheWrite: 2000 }, false).kind, 'hit');
  const m = classifyRequest({ ts: at(0), model: 'claude-sonnet-5-5', ttlMs: CACHE_1H }, at(1), 'claude-opus-5-5', u, false);
  assert.equal(m.kind === 'miss' && m.cause, 'model');
});

test('cache walk: sub-agent misses are kept apart from the lead; compaction is a likely cause', () => {
  const events = [
    usage(0, { cacheWrite: 50_000 }), // lead start-up
    usage(1, { cacheRead: 50_000, cacheWrite: 1000 }), // warm
    usage(12, { cacheWrite: 52_000 }), // idle miss
    ev('compact', 13, { compact: { pre: 52_000, post: 9000 } }),
    usage(13.5, { cacheWrite: 9_000 }), // after compaction
    usage(2, { cacheWrite: 20_000 }, {}, 'S1', 'A1'), // agent start-up
    usage(9, { cacheWrite: 21_000 }, {}, 'S1', 'A1'), // agent idle miss
  ];
  const { misses, workers } = walkCache(events);
  assert.deepEqual(misses.map((m) => [m.agent, m.cause]), [['A1', 'idle'], [null, 'idle'], [null, 'compaction']]);
  const lead = workers.find((w) => w.agent === null)!;
  assert.equal(lead.misses, 2);
  assert.equal(workers.find((w) => w.agent === 'A1')!.misses, 1);
});

test('state: the same command failing 3 times is a loop; a different command or a prompt clears it', () => {
  const s = new State();
  for (const e of [...bash(0, false, 'npm test', 't1'), ...bash(1, false, 'npm test', 't2')]) s.apply(e);
  assert.equal(s.snapshot(T0 + 120_000)[0].signals.looping.length, 0);
  for (const e of bash(2, false, 'npm test', 't3')) s.apply(e);
  const loop = s.snapshot(T0 + 180_000)[0].signals.looping;
  assert.equal(loop.length, 1);
  assert.match(loop[0].text, /failed 3 times in a row \(npm test\)/);
  for (const e of bash(3, true, 'npm run lint', 't4')) s.apply(e);
  assert.equal(s.snapshot(T0 + 240_000)[0].signals.looping.length, 0);

  for (const e of [...bash(4, false, 'npm test', 't5'), ...bash(5, false, 'npm test', 't6'), ...bash(6, false, 'npm test', 't7')]) s.apply(e);
  assert.equal(s.snapshot(T0 + 420_000)[0].signals.looping.length, 1);
  s.apply(ev('prompt', 7, { text: 'try another way' }));
  assert.equal(s.snapshot(T0 + 480_000)[0].signals.looping.length, 0);
});

test('state: the same tests failing 3 runs in a row is a loop', () => {
  const s = new State();
  for (let i = 0; i < 3; i++) s.apply(ev('tool.end', i, { tool: { name: 'Bash', useId: `x${i}`, ok: true }, tests: { passed: 7, failed: 2 } }));
  assert.match(s.snapshot(T0 + 240_000)[0].signals.looping[0].text, /Same tests failing 3 runs in a row \(2 failed\)/);
});

test('state: two agents editing one file in one folder conflict; different worktrees do not', () => {
  const s = new State();
  s.apply(ev('tool.start', 0, { tool: { name: 'Edit', useId: 'a', files: ['/work/app/src/x.ts'] } }, 'S1'));
  s.apply(ev('tool.start', 2, { tool: { name: 'Write', useId: 'b', files: ['/work/app/src/x.ts'] } }, 'S2'));
  s.apply({ ...ev('tool.start', 3, { tool: { name: 'Edit', useId: 'c', files: ['src/y.ts'] } }, 'S3'), session: { id: 'S3', project: '/work/app-wt1' } });
  s.apply({ ...ev('tool.start', 3, { tool: { name: 'Edit', useId: 'd', files: ['src/y.ts'] } }, 'S4'), session: { id: 'S4', project: '/work/app-wt2' } });
  const snap = s.snapshot(T0 + 4 * 60_000);
  const by = (id: string) => snap.find((x) => x.id === id)!.signals.conflicts;
  assert.equal(by('S1')[0].withSession, 'S2');
  assert.equal(by('S2')[0].withSession, 'S1');
  assert.deepEqual(by('S3'), []);
  assert.deepEqual(s.snapshot(T0 + 30 * 60_000).find((x) => x.id === 'S1')!.signals.conflicts, [], 'old edits stop counting');
});

test('state: spending with nobody asking shows as idle burn; a prompt ends it', () => {
  const s = new State();
  s.apply(ev('prompt', 0, { text: 'go' }));
  s.apply(usage(1, { cacheRead: 40_000, cacheWrite: 1000 }));
  assert.equal(s.snapshot(T0 + 2 * 60_000)[0].signals.idleUsdHour, undefined);
  s.apply(usage(20, { cacheWrite: 41_000 })); // woke up 19 minutes later, no prompt
  s.apply(usage(21, { cacheRead: 41_000 }));
  const idle = s.snapshot(T0 + 22 * 60_000)[0].signals.idleUsdHour;
  assert.ok(idle !== undefined && idle > 0.15, `idle spend ${idle}`);
  s.apply(ev('prompt', 23, { text: 'back' }));
  s.apply(usage(24, { cacheRead: 41_000 }));
  assert.equal(s.snapshot(T0 + 25 * 60_000)[0].signals.idleUsdHour, undefined);
});

test('state: warm-cache clock, context gauge, compactions and recent cache misses', () => {
  const s = new State();
  s.apply(usage(0, { cacheWrite: 200_000 }));
  s.apply(usage(10, { cacheWrite: 200_000, cacheWrite1h: 200_000 }));
  for (let i = 0; i < 3; i++) s.apply(ev('compact', 11 + i, { compact: { trigger: 'auto', pre: 260_000, post: 30_000 } }));
  const g = s.snapshot(T0 + 11 * 60_000)[0].signals;
  assert.equal(g.cacheMissesHour, 1);
  assert.equal(g.cache!.ttlMs, CACHE_1H, 'the last request wrote 1-hour cache');
  assert.equal(g.cache!.tokens, 200_000);
  assert.equal(g.cache!.rereadUsd!.toFixed(2), '1.60'); // 200k × $4 × 2
  assert.deepEqual(g.context, { tokens: 200_000, window: 1_000_000, pct: 20 });
  assert.equal(g.compactions, 3);
});

test('parse: compaction and stop-hook records keep metadata only; other system records are ignored', () => {
  const ctx = newContext('S1', null);
  const compact = parseLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: at(0), content: 'Conversation summary with sk-ant-api03-' + 'Z'.repeat(40), compactMetadata: { trigger: 'auto', preTokens: 262_000, postTokens: 31_000, durationMs: 9000, preservedSegment: { headUuid: 'x' } } }), ctx);
  assert.deepEqual(compact.events[0].compact, { trigger: 'auto', pre: 262_000, post: 31_000, ms: 9000 });
  assert.ok(!JSON.stringify(compact.events).includes('summary'));
  const stop = parseLine(JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', uuid: 'h1', timestamp: at(1), hookInfos: [{ command: 'API_TOKEN=supersecret bash /Users/me/.claude/hooks/check-tests.sh --strict', durationMs: 1400 }], preventedContinuation: false }), ctx);
  assert.deepEqual(stop.events[0].hook, { event: 'Stop', name: 'Stop:check-tests.sh', ms: 1400, blocked: false });
  assert.ok(!JSON.stringify(stop.events).includes('supersecret'));
  assert.equal(parseLine(JSON.stringify({ type: 'system', subtype: 'api_error', content: 'x' }), ctx).status, 'ignored');
  const tool = parseLine(JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: at(2), message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd app && npm run test', description: 'Run tests' } }] } }), ctx);
  assert.equal(tool.events[0].tool?.cmd?.head, 'npm run test');
});

test('allow suggestions: 5 prompts in 2 sessions; never for unsafe or already-allowed commands', () => {
  const perm = (head: string, i: number, session: string) => ev('needs_input', i, { needs: { type: 'permission', text: 'Allow?' }, tool: { name: 'Bash', cmd: { head, hash: head } } }, session);
  const needs = [...[0, 1, 2].map((i) => perm('npm run test', i, 'S1')), ...[3, 4].map((i) => perm('npm run test', i, 'S2')), ...[0, 1, 2, 3, 4].map((i) => perm('rm', i, `S${i}`)), ...[0, 1, 2, 3, 4].map((i) => perm('npm run lint', i, 'S1'))];
  const out = allowSuggestions(needs, () => []);
  assert.deepEqual(out.map((x) => [x.rule, x.count, x.sessions, x.project]), [['Bash(npm run test *)', 5, 2, '/work/app']]);
  assert.deepEqual(allowSuggestions(needs, () => ['Bash(npm run *)']), []);
});

test('hook health: medians, slow hooks, blocks and retries after a block', () => {
  const events = [
    ...[100, 120, 1500, 1800, 2000].map((ms, i) => ev('hook', i, { hook: { name: 'PreToolUse:Bash', ms, blocked: i === 0 } })),
    ev('tool.start', 0.5, { tool: { name: 'Bash', useId: 'r1' } }),
  ];
  const [h] = hookHealth(events);
  assert.equal(h.runs, 5);
  assert.equal(h.medianMs, 1500);
  assert.ok(h.slow);
  assert.equal(h.blocks, 1);
  assert.equal(h.retries, 1);
});

test('start-up baseline: a lasting jump is flagged; one big resumed session is not', () => {
  const day = 86_400_000;
  const f = (d: number, tokens: number) => ({ session: `s${d}`, project: '/work/app', ts: new Date(T0 + d * day).toISOString(), tokens });
  const steady = [0, 1, 2, 3, 4].map((d) => f(d, 40_000));
  assert.equal(startupBaseline([...steady, f(5, 40_000), f(6, 41_000), f(7, 200_000)])[0].flagged, false);
  const jumped = startupBaseline([...steady, f(5, 52_000), f(6, 53_000), f(7, 52_000)])[0];
  assert.equal(jumped.flagged, true);
  assert.equal(jumped.jumpPct, 30);
});

test('allow rule edits keep other settings and undo cleanly', () => {
  const before = { model: 'x', permissions: { deny: ['Read(.env)'] } };
  const added = withAllowRule(before, 'Bash(npm run test *)');
  assert.deepEqual(added.permissions, { deny: ['Read(.env)'], allow: ['Bash(npm run test *)'] });
  assert.deepEqual(withAllowRule(added, 'Bash(npm run test *)'), added, 'adding twice changes nothing');
  assert.deepEqual(withoutAllowRule(added, 'Bash(npm run test *)'), before);
  assert.deepEqual(withoutAllowRule(withAllowRule({}, 'Bash(pytest *)'), 'Bash(pytest *)'), {});
});
