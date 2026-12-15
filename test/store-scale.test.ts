// A large store must not block the server: a few very long sessions is the shape that once took minutes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CrewEvent } from '../src/core/event.ts';
import { Store } from '../src/core/store.ts';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const SESSIONS = 20;
const PER_SESSION = 3_000;

function bigStore() {
  const store = new Store(':memory:');
  const events: CrewEvent[] = [];
  for (let s = 0; s < SESSIONS; s++) {
    for (let i = 0; i < PER_SESSION; i++) {
      const ts = new Date(T0 + (s * PER_SESSION + i) * 1_000).toISOString();
      const session = { id: `S${s}`, project: '/work/app' };
      events.push({ v: 1, id: `u${s}-${i}`, ts, runtime: 'claude-code', source: 'transcript', kind: 'usage', session, agent: null, model: 'claude-opus-5-5', usage: { in: 10, out: 100, cacheRead: 1_000 + i, cacheWrite: 0 } });
      events.push({ v: 1, id: `t${s}-${i}`, ts, runtime: 'claude-code', source: 'transcript', kind: 'tool.start', session, agent: null, tool: { name: 'Read', useId: `r${s}-${i}` } });
    }
  }
  store.transaction(() => events.forEach((e) => store.insert(e)));
  return store;
}

test('large store: start-up context and history reads stay fast, in time order', () => {
  const store = bigStore();
  let t = Date.now();
  const first = store.firstUsages(new Date(0).toISOString());
  const firstMs = Date.now() - t;
  assert.equal(first.length, SESSIONS);
  assert.deepEqual(first.map((e) => e.id), Array.from({ length: SESSIONS }, (_, s) => `u${s}-0`));
  assert.ok(firstMs < 1_000, `firstUsages took ${firstMs} ms`);

  t = Date.now();
  const read = store.kindsSince(['usage', 'tool.start'], new Date(0).toISOString());
  const readMs = Date.now() - t;
  assert.equal(read.length, SESSIONS * PER_SESSION * 2);
  for (let i = 1; i < read.length; i++) assert.ok(read[i - 1].ts <= read[i].ts, 'oldest first');
  // Same timestamp: insert order (usage was inserted before its tool.start).
  assert.equal(read[0].kind, 'usage');
  assert.equal(read[1].kind, 'tool.start');
  assert.ok(readMs < 2_000, `kindsSince took ${readMs} ms`);
  store.close();
});
