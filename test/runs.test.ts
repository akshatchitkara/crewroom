// Phase 5: starting agents. Every test uses the fake CLI in test/fixtures; no real tokens, ever.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeCode } from '../src/adapters/claude-code/index.ts';
import { startApp } from '../src/app.ts';
import { Store } from '../src/core/store.ts';
import { BANNED_FLAGS, buildArgs, type Clock, decision, MODELS, modeFlag, MODES, permissionSummary, readRunsConfig, runSettings, versionAtLeast } from '../src/runs.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const SECRET = 'sk-ant-api03-SECRETSECRETSECRET';

test('argument list: never a banned flag or mode, for every form choice; prompt never in it', () => {
  for (const choice of MODES) for (const model of MODELS) for (const userMode of [undefined, 'default', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk', 'plan']) for (const resume of [false, true]) {
    const mode = modeFlag(choice, userMode);
    const args = buildArgs({ sessionId: '11111111-1111-1111-1111-111111111111', resume, mode, model, budgetUsd: 5, maxTurns: 100, settings: runSettings(4870, 'r') });
    for (const f of BANNED_FLAGS) assert.ok(!args.includes(f), `${f} in ${args}`);
    const m = args.indexOf('--permission-mode');
    if (m >= 0) assert.ok(['plan', 'acceptEdits', 'manual'].includes(args[m + 1]), args[m + 1]);
    assert.equal(args[0], '-p');
    assert.ok(args.includes(resume ? '--resume' : '--session-id'));
  }
  assert.equal(modeFlag('settings', 'bypassPermissions'), 'manual');
  assert.equal(modeFlag('settings', 'auto'), 'manual');
  assert.equal(modeFlag('settings', 'acceptEdits'), undefined);
  assert.throws(() => buildArgs({ sessionId: 'x', resume: false, mode: 'bypassPermissions', model: 'default', budgetUsd: 1, maxTurns: 1, settings: '{}' }), /refusing/);
  const settings = JSON.parse(runSettings(4870, 'abc'));
  assert.deepEqual(Object.keys(settings), ['hooks']); // nothing in permissions
  assert.equal(settings.hooks.PermissionRequest[0].hooks[0].url, 'http://127.0.0.1:4870/api/runs/abc/permission');
});

test('config: off by default, CREWROOM_NO_RUNS forces it off, limits are clamped', () => {
  const home = mkdtempSync(join(tmpdir(), 'crewroom-runs-'));
  assert.equal(readRunsConfig(home, {}).enabled, false);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ runs: { enabled: true, maxConcurrent: -3, maxBudgetUsd: 'lots' } }));
  const c = readRunsConfig(home, {});
  assert.equal(c.enabled, true);
  assert.equal(c.maxConcurrent, 2);
  assert.equal(c.maxBudgetUsd, 5);
  assert.equal(readRunsConfig(home, { CREWROOM_NO_RUNS: '1' }).enabled, false);
  assert.ok(versionAtLeast('2.1.346 (Claude Code)', '2.1.302'));
  assert.ok(!versionAtLeast('2.1.99', '2.1.302'));
});

test('permission summary: command head only, secrets hidden', () => {
  const s = permissionSummary({ tool_name: 'Bash', tool_input: { command: `curl -H "Authorization: Bearer ${SECRET}" https://x` } });
  assert.equal(s.tool, 'Bash');
  assert.ok(!JSON.stringify(s).includes(SECRET));
  assert.equal(permissionSummary({ tool_name: 'Read', tool_input: { file_path: '/w/.env' } }).detail, '[secret file]');
  assert.deepEqual(decision('allow'), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
});

/** A manual clock: timers run only when the test says so. */
function manualClock() {
  const timers: { fn: () => void; at: number; done: boolean }[] = [];
  let t = Date.now();
  const clock: Clock = { now: () => t, setTimeout: (fn, ms) => { const x = { fn, at: t + ms, done: false }; timers.push(x); return x; }, clearTimeout: (x) => { if (x) (x as { done: boolean }).done = true; } };
  const advance = (ms: number) => {
    t += ms;
    for (const x of timers) if (!x.done && x.at <= t) { x.done = true; x.fn(); }
  };
  return { clock, advance };
}

async function setup(opts: { config?: object; clock?: Clock; watch?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'crewroom-runs-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const other = join(root, 'other');
  mkdirSync(project, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(home, { recursive: true });
  const log = join(root, 'fake.log');
  process.env.FAKE_CLAUDE_LOG = log;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  delete process.env.CREWROOM_NO_RUNS;
  // The owner has used Claude Code in `project`, so it is a known folder.
  const pre = new Store(join(home, 'crewroom.db'));
  pre.insert({ v: 1, id: 'p1', ts: new Date().toISOString(), runtime: 'claude-code', source: 'transcript', kind: 'prompt', session: { id: 'old', project }, text: 'hi' });
  pre.close();
  writeFileSync(join(home, 'config.json'), JSON.stringify({ runs: { enabled: true, claudePath: FAKE, ...opts.config } }));
  const app = await startApp({ port: 0, home, backfillHours: 24, adapters: opts.watch ? [claudeCode] : [], runsClock: opts.clock });
  await app.ready;
  const key = new URL(app.openUrl).hash.replace('#key=', '');
  const post = (path: string, body: object, headers: Record<string, string> = { 'x-crewroom-ui': '1', 'x-crewroom-key': key }) =>
    fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const calls = () => {
    try {
      return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await ok())) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const runs = async () => (await (await fetch(`${app.url}/api/runs`)).json()) as any;
  const actions = async () => (await (await fetch(`${app.url}/api/actions`)).json()) as any[];
  const token = readFileSync(join(home, 'token'), 'utf8').trim();
  const hook = (payload: object) => fetch(`${app.url}/api/hook`, { method: 'POST', headers: { 'x-crewroom-token': token, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { app, home, project, other, root, key, post, calls, until, runs, actions, hook };
}

test('start: refused without the launch key, header or own Origin; refused for unknown folders and bad input', async () => {
  const t = await setup();
  const ok = { folder: t.project, prompt: 'hello', mode: 'settings', model: 'default' };
  assert.equal((await t.post('/api/runs', ok, { 'x-crewroom-ui': '1' })).status, 403);
  assert.equal((await t.post('/api/runs', ok, { 'x-crewroom-key': t.key })).status, 403);
  assert.equal((await t.post('/api/runs', ok, { 'x-crewroom-ui': '1', 'x-crewroom-key': t.key, origin: 'http://evil.example' })).status, 403);
  assert.equal((await t.post('/api/runs', ok, { 'x-crewroom-ui': '1', 'x-crewroom-key': 'x'.repeat(48) })).status, 403);
  let linked = true;
  try {
    symlinkSync(t.other, join(t.root, 'link'), 'dir');
  } catch {
    linked = false; // Windows without the right to make links
  }
  for (const bad of [{ folder: t.other }, { folder: join(t.project, '..', 'other') }, ...(linked ? [{ folder: join(t.root, 'link') }] : []), { mode: 'bypassPermissions' }, { model: 'gpt' }, { prompt: 'x'.repeat(20_001) }, { prompt: '' }]) {
    const r = await t.post('/api/runs', { ...ok, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(t.calls().length, 0, 'nothing was started');
  const page = await fetch(t.app.url);
  assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'none'");
  await t.app.close();
});

test('start, permission allow once and deny, follow-up, audit; the prompt never in argv, audit or API', async () => {
  const t = await setup();
  const prompt = `ASK please deploy with ${SECRET}`;
  const r = await t.post('/api/runs', { folder: t.project, prompt, mode: 'acceptEdits', model: 'sonnet' });
  assert.equal(r.status, 202);
  const run = await r.json();
  await t.until(async () => (await t.runs()).pending.length === 1);
  const p = (await t.runs()).pending[0];
  assert.equal(p.tool, 'Bash');
  assert.equal(p.detail, 'npm run deploy');
  // Another token can't answer for this run.
  const bad = await fetch(`${t.app.url}/api/runs/${run.id}/permission`, { method: 'POST', headers: { 'x-crewroom-run': 'nope' }, body: '{}' });
  assert.equal(bad.status, 401);
  assert.equal((await t.post(`/api/permissions/${p.id}`, { behavior: 'allow' })).status, 200);
  await t.until(() => t.calls().some((c) => c.hookAnswer));
  const answer = t.calls().find((c) => c.hookAnswer).hookAnswer;
  assert.deepEqual(answer.hookSpecificOutput.decision, { behavior: 'allow' }); // no updatedPermissions, ever
  await t.until(async () => (await t.runs()).list[0].status === 'done');
  const first = t.calls()[0];
  assert.equal(first.prompt, prompt); // on stdin
  assert.ok(!first.args.join(' ').includes('deploy'), 'prompt not in argv');
  assert.deepEqual(first.args.slice(first.args.indexOf('--permission-mode'), first.args.indexOf('--permission-mode') + 2), ['--permission-mode', 'acceptEdits']);
  assert.equal(first.args[first.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(first.cwd, realpathSync(t.project));

  // Follow-up: --resume with the same session, then Deny.
  assert.equal((await t.post(`/api/runs/${run.id}/followup`, { prompt: 'ASK again' })).status, 202);
  await t.until(async () => (await t.runs()).pending.length === 1);
  await t.post(`/api/permissions/${(await t.runs()).pending[0].id}`, { behavior: 'deny' });
  await t.until(() => t.calls().filter((c) => c.hookAnswer).length === 2);
  assert.equal(t.calls().filter((c) => c.hookAnswer)[1].hookAnswer.hookSpecificOutput.decision.behavior, 'deny');
  const second = t.calls().filter((c) => c.args)[1];
  assert.equal(second.args[second.args.indexOf('--resume') + 1], run.session);
  await t.until(async () => (await t.runs()).list[0].status !== 'running');

  const actions = await t.actions();
  const kinds = actions.map((a) => a.action).reverse();
  assert.deepEqual(kinds, ['run.start', 'permission.allow', 'run.exit', 'run.followup', 'permission.deny', 'run.exit']);
  const start = actions.find((a) => a.action === 'run.start');
  assert.equal(start.promptLen, prompt.length);
  assert.match(start.promptHash, /^[0-9a-f]{16}$/);
  assert.equal(actions.find((a) => a.action === 'run.exit').costUsd, 0.02);
  const everything = JSON.stringify([actions, await t.runs(), await (await fetch(`${t.app.url}/api/state`)).json()]);
  assert.ok(!everything.includes(SECRET) && !everything.includes('please deploy'), 'no prompt text or secret leaves');
  const db = readFileSync(join(t.home, 'crewroom.db')).toString('latin1');
  assert.ok(!db.includes('please deploy'));
  await t.app.close();
});

test('limits: a third run at once and runs past the daily cap are refused', async () => {
  const t = await setup({ config: { dailyUsd: 0.02 } });
  const start = (prompt: string) => t.post('/api/runs', { folder: t.project, prompt, mode: 'settings', model: 'default' });
  assert.equal((await start('LONG one')).status, 202);
  assert.equal((await start('LONG two')).status, 202);
  const third = await start('LONG three');
  assert.equal(third.status, 429);
  assert.match((await third.json()).error, /limit is 2/);
  assert.equal((await t.post('/api/runs/stop-all', {})).status, 200);
  await t.until(async () => (await t.runs()).list.every((r: any) => r.status === 'stopped'));
  // A quick run reports $0.02, which reaches the $0.02 daily cap (stopped runs may report nothing).
  assert.equal((await start('quick')).status, 202);
  await t.until(async () => (await t.runs()).list.some((r: any) => r.status === 'done'));
  const capped = await start('quick again');
  assert.equal(capped.status, 429);
  assert.match((await capped.json()).error, /daily limit/);
  assert.ok((await t.actions()).some((a) => a.action === 'run.start' && /refused/.test(a.result)));
  await t.app.close();
});

test('stop: SIGINT first, then SIGTERM, then kill; follow-up only after exit', async () => {
  const { clock, advance } = manualClock();
  const t = await setup({ clock });
  const r = await (await t.post('/api/runs', { folder: t.project, prompt: 'IGNORE-ALL', mode: 'plan', model: 'default' })).json();
  await t.until(() => t.calls().length === 1);
  await new Promise((res) => setTimeout(res, 150)); // let it install its handlers
  assert.equal((await t.post(`/api/runs/${r.id}/followup`, { prompt: 'more' })).status, 409);
  assert.equal((await t.post(`/api/runs/${r.id}/stop`, {})).status, 200);
  if (process.platform === 'win32') {
    // Windows has no catchable SIGINT for a child: the first signal ends it.
    await t.until(async () => (await t.runs()).list[0].status === 'stopped');
    return t.app.close();
  }
  await new Promise((res) => setTimeout(res, 200));
  assert.equal((await t.runs()).list[0].status, 'stopping'); // ignores SIGINT
  advance(10_000);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal((await t.runs()).list[0].status, 'stopping'); // ignores SIGTERM too
  advance(10_000);
  await t.until(async () => (await t.runs()).list[0].status === 'stopped');
  assert.ok((await t.runs()).list[0].canFollowUp);
  await t.app.close();
});

test('permission: no answer in 10 minutes means deny; stopping crewroom stops its runs', async () => {
  const { clock, advance } = manualClock();
  const t = await setup({ clock });
  await t.post('/api/runs', { folder: t.project, prompt: 'ASK', mode: 'settings', model: 'default' });
  await t.until(async () => (await t.runs()).pending.length === 1);
  advance(10 * 60_000);
  await t.until(() => t.calls().some((c) => c.hookAnswer));
  const d = t.calls().find((c) => c.hookAnswer).hookAnswer.hookSpecificOutput.decision;
  assert.equal(d.behavior, 'deny');
  assert.match(d.message, /No answer/);
  assert.ok((await t.actions()).some((a) => a.action === 'permission.timeout'));
  await t.post('/api/runs', { folder: t.project, prompt: 'LONG', mode: 'settings', model: 'default' });
  await t.until(() => t.calls().filter((c) => c.args).length === 2);
  const pid = t.calls().filter((c) => c.args)[1].pid;
  await t.app.close();
  assert.throws(() => process.kill(pid, 0), 'the run is gone after close');
});

test('off: no runs when the feature is off or CREWROOM_NO_RUNS is set', async () => {
  const t = await setup({ config: { enabled: false } });
  const r = await t.post('/api/runs', { folder: t.project, prompt: 'hi', mode: 'settings', model: 'default' });
  assert.equal(r.status, 403);
  const state = (await t.runs());
  assert.equal(state.enabled, false);
  assert.match(state.reason, /crewroom runs on/);
  assert.deepEqual(state.folders, []);
  await t.app.close();
  process.env.CREWROOM_NO_RUNS = '1';
  const u = await setup();
  process.env.CREWROOM_NO_RUNS = '1';
  assert.equal((await u.runs()).enabled, false);
  delete process.env.CREWROOM_NO_RUNS;
  await u.app.close();
});

test('part B: continue a session started elsewhere: in place once it ended, otherwise as a copy', async () => {
  const t = await setup({ watch: true });
  const open = '11111111-2222-4333-8444-555555555555';
  const ended = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  for (const id of [open, ended]) assert.equal((await t.hook({ session_id: id, hook_event_name: 'UserPromptSubmit', cwd: t.project, prompt: 'work', prompt_id: `p-${id}` })).status, 204);
  assert.equal((await t.hook({ session_id: ended, hook_event_name: 'SessionEnd', cwd: t.project, reason: 'exit' })).status, 204);
  const go = (session: string) => t.post('/api/runs/continue', { session, prompt: 'carry on', mode: 'settings', model: 'default' });

  // Ended: resumed in place, same session ID, no fork.
  const a = await go(ended);
  assert.equal(a.status, 202);
  await t.until(async () => (await t.runs()).list.length === 1 && (await t.runs()).list[0].status === 'done');
  const inPlace = t.calls().filter((c) => c.args)[0].args;
  assert.equal(inPlace[inPlace.indexOf('--resume') + 1], ended);
  assert.ok(!inPlace.includes('--fork-session'));
  assert.equal((await t.runs()).list[0].session, ended);

  // Still open: a copy with --fork-session, under the new ID the CLI reports.
  const b = await go(open);
  assert.equal(b.status, 202);
  await t.until(async () => (await t.runs()).list.length === 2 && (await t.runs()).list.every((r: any) => r.status === 'done'));
  const copyArgs = t.calls().filter((c) => c.args)[1].args;
  assert.equal(copyArgs[copyArgs.indexOf('--resume') + 1], open);
  assert.ok(copyArgs.includes('--fork-session'));
  const copy = (await t.runs()).list.find((r: any) => r.continued?.from === open);
  assert.equal(copy.continued.copy, true);
  assert.notEqual(copy.session, open);
  assert.match(copy.session, /^[0-9a-f-]{36}$/);

  // A follow-up on the copy resumes the copy, never the original.
  const fu = await t.post(`/api/runs/${copy.id}/followup`, { prompt: 'more' });
  assert.equal(fu.status, 202);
  await t.until(() => t.calls().filter((c) => c.args).length === 3);
  const follow = t.calls().filter((c) => c.args)[2].args;
  assert.equal(follow[follow.indexOf('--resume') + 1], copy.session);
  assert.ok(!follow.includes('--fork-session'));
  await t.until(async () => (await t.runs()).list.every((r: any) => r.status !== 'running'));

  // A crewroom run is continued with its own follow-up box; unknown sessions are refused.
  assert.equal((await go(ended)).status, 409);
  assert.equal((await go('99999999-9999-4999-8999-999999999999')).status, 400);
  const kinds = (await t.actions()).map((x) => x.action);
  assert.equal(kinds.filter((k) => k === 'run.continue').length, 2);
  assert.ok((await t.actions()).some((x) => x.action === 'run.continue' && /copy of/.test(x.result)));
  await t.app.close();
});

test('launch key: one file per port; a background copy (port 0) writes none and never replaces it', async () => {
  const t = await setup();
  // setup's app is on port 0: no key file at all.
  assert.ok(!existsSync(join(t.home, 'launch-key')));
  const a = await startApp({ port: 4897, home: t.home, backfillHours: 0, adapters: [] });
  const fileKey = () => readFileSync(join(t.home, 'launch-key-4897'), 'utf8').trim();
  assert.equal(fileKey(), new URL(a.openUrl).hash.replace('#key=', ''));
  const before = fileKey();
  const bg = await startApp({ port: 0, home: t.home, backfillHours: 0, adapters: [] });
  await bg.close();
  assert.equal(fileKey(), before, 'import-style copy left the console key alone');
  await a.close();
  assert.ok(!existsSync(join(t.home, 'launch-key-4897')), 'removed on close');
  await t.app.close();
});
