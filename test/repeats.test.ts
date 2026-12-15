// Phase 4 part B: repeated work, on synthetic events only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withAgentModel } from '../src/agent-file.ts';
import type { CrewEvent } from '../src/core/event.ts';
import { hotFiles, promptOutcomes, roleModels, subagentOverlap } from '../src/core/repeats.ts';

const T0 = Date.parse('2026-12-15T10:00:00.000Z');
let n = 0;
function ev(kind: CrewEvent['kind'], sec: number, extra: Partial<CrewEvent> = {}, agent: { id: string; type?: string } | null = null, session = 'S1'): CrewEvent {
  return { v: 1, id: `e${n++}`, ts: new Date(T0 + sec * 1000).toISOString(), runtime: 'claude-code', source: 'transcript', kind, session: { id: session, project: '/work/app' }, agent, ...extra };
}
const read = (sec: number, file: string, agent: { id: string; type?: string } | null = null, session = 'S1') => ev('tool.start', sec, { tool: { name: 'Read', useId: `r${n}`, files: [file] } }, agent, session);
const edit = (sec: number, file: string, agent: { id: string; type?: string } | null = null) => ev('tool.start', sec, { tool: { name: 'Edit', useId: `w${n}`, files: [file] } }, agent);
const grep = (sec: number, pattern: string, agent: { id: string; type?: string } | null = null) => ev('tool.start', sec, { tool: { name: 'Grep', useId: `g${n}`, summary: pattern } }, agent);
const use = (sec: number, model: string, agent: { id: string; type?: string } | null = null, u = { in: 1000, out: 1000, cacheRead: 98_000, cacheWrite: 0 }) => ev('usage', sec, { model, usage: u }, agent);

test('hot files: 5 reads across agents and sessions; the read that checks an edit does not count', () => {
  const A = { id: 'A1', type: 'Explore' };
  const events = [read(1, 'src/x.ts'), read(2, 'src/x.ts', A), read(3, 'src/x.ts', null, 'S2'), read(4, 'src/x.ts'), edit(5, 'src/x.ts'), read(6, 'src/x.ts'), read(7, 'src/x.ts', A), read(8, '[secret file]'),
    ...[0, 1, 2, 3, 4].map((i) => grep(10 + i, 'TODO')), read(20, 'src/x.ts', null, 'S9')];
  events.at(-1)!.session.project = '/other';
  const hot = hotFiles(events, '/work/app');
  assert.deepEqual(hot.files.map((f) => [f.file, f.reads, f.sessions, f.agents]), [['src/x.ts', 5, 2, 3]]);
  assert.deepEqual(hot.searches.map((x) => [x.tool, x.pattern, x.runs]), [['Grep', 'TODO', 5]]);
  assert.deepEqual(hotFiles(events, '/work/app', 6).files, []);
});

test('sub-agent overlap: two explorers reading the same files are named by role and order', () => {
  const e1 = { id: 'a', type: 'Explore' };
  const e2 = { id: 'b', type: 'Explore' };
  const r = { id: 'c', type: 'reviewer' };
  const files = ['a', 'b', 'c', 'd', 'e', 'f'].map((f) => `src/${f}.ts`);
  const events = [...files.map((f, i) => read(i, f, e1)), ...files.map((f, i) => read(20 + i, f, e2)), read(40, 'docs/x.md', r), read(41, 'src/a.ts', r), read(42, 'docs/y.md', r), read(43, 'docs/z.md', r), read(44, 'lead-only.ts')];
  const pairs = subagentOverlap(events);
  assert.deepEqual(pairs.map((p) => [p.a, p.b, p.shared]), [['Explore #1', 'Explore #2', 6]]);
});

test('role models: a role that mostly looks, on Opus, gets a Sonnet estimate from the same tokens', () => {
  const A = { id: 'A1', type: 'Explore' };
  const events = [use(1, 'claude-opus-5-5', A), use(2, 'claude-opus-5-5', A), ...Array.from({ length: 9 }, (_, i) => read(3 + i, `f${i}`, A)), edit(20, 'f1', A),
    use(30, 'claude-sonnet-5-5', { id: 'B1', type: 'builder' }), ...Array.from({ length: 10 }, (_, i) => edit(31 + i, `g${i}`, { id: 'B1', type: 'builder' }))];
  const [explore, builder] = roleModels(events);
  assert.equal(explore.role, 'Explore');
  assert.equal(explore.model, 'claude-opus-5-5');
  assert.equal(explore.lookShare, 0.9);
  assert.equal(explore.suggest, true);
  // per request: 1000×$4 + 1000×$20 + 98k×$0.20 = $0.0436 on Opus; on Sonnet 5.5: $0.002 + $0.01 + $0.0098 = $0.0218
  assert.equal(explore.usd!.toFixed(4), '0.0872');
  assert.equal(explore.cheaperUsd!.toFixed(4), '0.0436');
  assert.equal(builder.suggest, false);
});

test('prompt outcomes: requests, tokens, files and tests per prompt; a quick follow-up is marked', () => {
  const events = [
    ev('prompt', 0, { text: 'Fix the login bug' }),
    use(1, 'claude-opus-5-5'), edit(2, 'src/login.ts'), edit(3, 'src/login.ts'), edit(4, 'src/session.ts'), use(5, 'claude-opus-5-5', { id: 'A', type: 'tester' }),
    ev('tool.end', 6, { tool: { name: 'Bash', useId: 't', ok: true }, tests: { passed: 9, failed: 1 } }),
    ev('prompt', 60, { text: 'no, keep the old token format' }),
    use(61, 'gpt-5.5'),
    ev('prompt', 900, { text: 'thanks' }),
  ];
  const [third, second, first] = promptOutcomes(events);
  assert.equal(first.text, 'Fix the login bug');
  assert.equal(first.turns, 2);
  assert.equal(first.tokens, 200_000);
  assert.equal(first.files, 2);
  assert.deepEqual(first.tests, { passed: 9, failed: 1 });
  assert.equal(first.corrected, true, 'next prompt came 54 s after the work ended');
  assert.equal(first.usd!.toFixed(4), '0.0872');
  assert.equal(second.usd, undefined, 'no price for gpt-5.5');
  assert.equal(second.corrected, false);
  assert.equal(third.turns, 0);
});

test('agent file: only the frontmatter model line changes', () => {
  const text = '---\nname: explorer\nmodel: opus\ntools: Read\n---\nBody mentions model: opus too.\n';
  assert.deepEqual(withAgentModel(text, 'sonnet'), { text: '---\nname: explorer\nmodel: sonnet\ntools: Read\n---\nBody mentions model: opus too.\n', before: 'model: opus' });
  assert.equal(withAgentModel('---\nname: x\n---\nhi', 'haiku')!.text, '---\nname: x\nmodel: haiku\n---\nhi');
  assert.equal(withAgentModel('no frontmatter', 'sonnet'), undefined);
});
