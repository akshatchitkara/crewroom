import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Same values as serve.ts (not imported: importing it would start a second server).
const HOME = join(tmpdir(), 'crewroom-e2e', 'home');
const FAKE_SECRET = 'sk-ant-api03-' + 'E2E'.repeat(12);
const token = () => readFileSync(join(HOME, 'token'), 'utf8').trim();

async function hook(request: import('@playwright/test').APIRequestContext, payload: object) {
  const res = await request.post('/api/hook', { headers: { 'x-crewroom-token': token() }, data: payload });
  expect(res.status()).toBe(204);
}

test('board groups sessions by project and shows tests, spend and agents', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /shop/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /blog/ })).toBeVisible();
  const row = page.getByRole('row', { name: /Checkout redesign/ });
  await expect(row).toContainText('Tests: 12 passed, 1 failed');
  await expect(row).toContainText('$1.25');
  await expect(row).toContainText('1 working of 1');
});

test('a secret in a prompt never reaches the API or the page', async ({ page, request }) => {
  const state = await (await request.get('/api/state')).text();
  const timeline = await (await request.get('/api/timeline?session=s-shop&agent=lead')).text();
  expect(state).not.toContain(FAKE_SECRET);
  expect(timeline).not.toContain(FAKE_SECRET);
  expect(timeline).toContain('Test key: [hidden]');
  await page.goto('/');
  await page.getByRole('row', { name: /Checkout redesign/ }).click();
  await expect(page.locator('#timeline')).toContainText('You: Fix the checkout bug. Test key: [hidden]');
  expect(await page.content()).not.toContain(FAKE_SECRET);
  // Nor the database on disk (main file and write-ahead log).
  for (const f of ['crewroom.db', 'crewroom.db-wal']) {
    let bytes = '';
    try {
      bytes = readFileSync(join(HOME, f)).toString('latin1');
    } catch {
      continue;
    }
    expect(bytes).not.toContain(FAKE_SECRET);
    expect(bytes.length).toBeGreaterThan(0);
  }
});

test('keyboard: open a session timeline from the board', async ({ page }) => {
  await page.goto('/');
  const row = page.getByRole('row', { name: /Checkout redesign/ });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#tl-who')).toContainText('Lead · Checkout redesign');
  await expect(page.locator('#timeline')).toContainText('Bash: Run unit tests');
  await expect(page.locator('#timeline')).toContainText('Hook PostToolUse:Bash blocked a step');
});

test('a permission prompt reaches the inbox within a second and clears when answered', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: /Inbox/ }).click();
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  await expect(page.getByText(/hooks are installed/)).toBeVisible();

  const sent = Date.now();
  await hook(request, { session_id: 's-blog', hook_event_name: 'Notification', cwd: '/work/blog', message: 'Claude needs your permission to use Bash' });
  await expect(page.locator('#inbox-list').getByText('Claude needs your permission to use Bash', { exact: true })).toBeVisible({ timeout: 1500 });
  expect(Date.now() - sent).toBeLessThan(1500);
  await expect(page).toHaveTitle('(1) crewroom');
  await expect(page.locator('#inbox-list').getByRole('button', { name: 'Copy resume command' })).toBeVisible();

  await hook(request, { session_id: 's-blog', hook_event_name: 'UserPromptSubmit', prompt: 'yes, go ahead', prompt_id: 'bp2' });
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  await expect(page).toHaveTitle('crewroom');
});

test('cost view labels API-equivalent spend and estimates', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByText(/not your bill on a subscription/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'By agent role' })).toBeVisible();
  await expect(page.locator('#cost-body')).toContainText('lead');
  await expect(page.locator('#cost-body')).toContainText('estimate');
});

test('hook posts without the token, and import without the UI header, are refused', async ({ request }) => {
  expect((await request.post('/api/hook', { data: {} })).status()).toBe(401);
  expect((await request.post('/api/import')).status()).toBe(403);
  expect((await request.get('/api/state', { headers: { host: 'evil.example' } })).status()).toBe(421);
});

test('office: a room per project, sprites, and a keyboard list that opens timelines', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Office' }).click();
  await expect(page.locator('#office-canvas')).toHaveAttribute('data-art', 'sprites');
  const list = page.locator('#office-list');
  await expect(list.getByRole('heading')).toHaveText([/work\/shop/, /work\/api/, /work\/blog/, /work\/web/]);
  await list.getByRole('button', { name: 'tester' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#tl-who')).toContainText('tester · Checkout redesign');
  await expect(page.locator('#timeline')).toContainText('Read');
});

test('office: clicking a character opens its timeline', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Office' }).click();
  await expect(page.locator('#office-canvas')).toHaveAttribute('data-art', 'sprites');
  const point = await page.locator('#office-canvas').evaluate((c: any) => {
    const hit = c.office.hits.find((h: any) => h.worker.role === 'tester');
    const r = c.getBoundingClientRect();
    return { x: ((hit.x + hit.w / 2) / c.office.W) * r.width, y: ((hit.y + hit.h / 2) / c.office.H) * r.height };
  });
  await page.locator('#office-canvas').click({ position: point });
  await expect(page.locator('#tl-who')).toContainText('tester · Checkout redesign');
});

test('office: needs-you shows in the office and the inbox together', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Office' }).click();
  await hook(request, { session_id: 's-blog', hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: '/work/blog', message: 'Claude needs your permission to use Bash' });
  const blog = page.locator('#office-list .room', { hasText: 'work/blog' });
  await expect(blog.getByText('Needs you')).toBeVisible({ timeout: 1500 });
  await expect(page.locator('#inbox-count')).toHaveText('(1)');
  await hook(request, { session_id: 's-blog', hook_event_name: 'UserPromptSubmit', prompt: 'ok', prompt_id: 'bp3' });
  await expect(blog.getByText('Needs you')).toHaveCount(0);
});

test('office: falls back to drawn sprites when the sheets cannot load', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/sprites/**', (r) => r.abort());
  await page.goto('/');
  await page.getByRole('tab', { name: 'Office' }).click();
  await expect(page.locator('#office-canvas')).toHaveAttribute('data-art', 'fallback');
  await expect(page.locator('#office-list').getByRole('button', { name: 'tester' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the same hook sent twice (plugin and settings both installed) counts once', async ({ page, request }) => {
  const payload = { session_id: 's-blog', hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: '/work/blog', message: 'Allow the twin test?' };
  await hook(request, payload);
  await hook(request, payload);
  await page.goto('/');
  await page.getByRole('row', { name: /Blog post draft/ }).click();
  await expect(page.locator('#timeline').getByText('Needs you: Allow the twin test?')).toHaveCount(1);
  await hook(request, { session_id: 's-blog', hook_event_name: 'UserPromptSubmit', prompt: 'ok', prompt_id: 'bp4' });
});

test('Codex and Copilot sessions show with their tool, needs-you items and resume commands', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.locator('#watching')).toHaveText('Watching: Claude Code, Codex CLI (experimental), Copilot CLI (experimental)');
  const api = page.getByRole('row', { name: /work\/api/ });
  await expect(api).toContainText('Codex CLI · experimental');
  const web = page.getByRole('row', { name: /work\/web/ });
  await expect(web).toContainText('Copilot CLI · experimental');
  await expect(page.getByRole('row', { name: /Checkout redesign/ })).toContainText('Claude Code');

  const post = async (path: string, payload: object) => {
    const res = await request.post(path, { headers: { 'x-crewroom-token': token() }, data: payload });
    expect(res.status()).toBe(204);
  };
  await post('/api/hook/codex', { session_id: 'cx-api', hook_event_name: 'PermissionRequest', cwd: '/work/api', tool_name: 'Bash', tool_input: { command: 'git push', description: 'Push the branch' } });
  await post('/api/hook/copilot/permissionRequest', { sessionId: 'cp-web', cwd: '/work/web', toolName: 'bash' });
  await page.getByRole('tab', { name: /Inbox/ }).click();
  const list = page.locator('#inbox-list');
  const cx = list.locator('.inbox-item', { hasText: 'Allow Bash: Push the branch?' });
  const cp = list.locator('.inbox-item', { hasText: 'Allow bash?' });
  await expect(cx).toContainText('Codex CLI · experimental');
  await expect(cx.getByRole('button', { name: 'Copy resume command' })).toHaveAttribute('data-command', 'codex resume cx-api');
  await expect(cp.getByRole('button', { name: 'Copy resume command' })).toHaveAttribute('data-command', 'copilot --resume=cp-web');

  // An unknown tool is refused, and so is a tool hook without the token.
  expect((await request.post('/api/hook/nope', { headers: { 'x-crewroom-token': token() }, data: {} })).status()).toBe(404);
  expect((await request.post('/api/hook/codex', { data: {} })).status()).toBe(401);

  // Answering clears them: Codex starts a new turn, Copilot ends the session.
  await post('/api/hook/codex', { session_id: 'cx-api', hook_event_name: 'SessionEnd', reason: 'exit' });
  await post('/api/hook/copilot/sessionEnd', { sessionId: 'cp-web', reason: 'complete' });
  await expect(cx).toHaveCount(0);
  await expect(cp).toHaveCount(0);
});

test('phase 4: board signals, timeline cache lines, worth-a-look items and the warm-cache clock', async ({ page, request }) => {
  await page.goto('/');
  const row = page.getByRole('row', { name: /Payment retry/ });
  await expect(row).toContainText('looping');
  await expect(row).toContainText('2 agents editing src/cart.ts');
  await expect(row).toContainText("spending while you're away");
  await expect(row).toContainText('13%'); // 125k of a 1M window

  await row.click();
  const tl = page.locator('#timeline');
  await expect(tl).toContainText('Cache rebuilt: 125k tokens, ≈$0.60 (likely: idle 6 min, cache lasts 5 min)');
  await expect(tl).toContainText('Cache rebuilt: 31k tokens');
  await expect(tl).toContainText('(likely: right after a compaction)');
  await expect(tl).toContainText('Auto-compacted: 262k → 31k tokens');
  expect(await page.content()).not.toContain('summary text never read');

  await page.getByRole('tab', { name: /Inbox/ }).click();
  const worth = page.locator('#worth-list');
  await expect(worth.getByRole('heading', { name: 'Worth a look' })).toBeVisible();
  const stuck = worth.locator('.inbox-item', { hasText: 'May be stuck' });
  await expect(stuck).toContainText('Same command failed 3 times in a row (npm run test:payments)');
  await expect(worth.locator('.inbox-item', { hasText: 'Edit conflict' })).toContainText('/work/shop/src/cart.ts');
  await expect(worth.locator('.inbox-item', { hasText: "Spending while you're away" })).toBeVisible();

  // Warm-cache clock on a waiting session.
  await hook(request, { session_id: 's-loop', hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: '/work/shop', message: 'Claude needs your permission to use Bash' });
  await expect(page.locator('#inbox-list .inbox-item', { hasText: 'Payment retry' })).toContainText(/Cache warm for about [1-5] more min/);

  // Mute hides the loop for this session only.
  await stuck.getByRole('button', { name: 'Mute for this session' }).click();
  await expect(worth.locator('.inbox-item', { hasText: 'May be stuck' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(page.getByRole('row', { name: /Payment retry/ })).not.toContainText('looping');
  await page.evaluate(() => localStorage.removeItem('crewroom-muted'));
  await hook(request, { session_id: 's-loop', hook_event_name: 'UserPromptSubmit', prompt: 'ok', prompt_id: 'lp9' });
});

test('phase 4: a permission prompt that keeps coming back becomes a narrow allow-rule suggestion', async ({ page, request }) => {
  const ask = (session: string, i: number, command: string) =>
    hook(request, { session_id: session, hook_event_name: 'PermissionRequest', cwd: session === 's-blog' ? '/work/blog' : '/work/shop', tool_name: 'Bash', tool_input: { command, description: `run ${i}` } });
  for (let i = 0; i < 3; i++) await ask('s-shop', i, 'npm run lint -- --fix');
  for (let i = 3; i < 5; i++) await ask('s-blog', i, 'npm run lint');
  for (let i = 0; i < 5; i++) await ask(i % 2 ? 's-shop' : 's-blog', i, 'rm -rf dist');
  await page.goto('/');
  await page.getByRole('tab', { name: /Inbox/ }).click();
  const card = page.locator('#worth-list .inbox-item', { hasText: 'Suggested allow rule' });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('Asked for permission 5 times in 7 days, in 2 sessions');
  await expect(card.getByRole('button', { name: 'Copy command' })).toHaveAttribute('data-command', "cd '/work/shop' && npx crewroom allow add 'Bash(npm run lint *)' --scope local");
  await card.getByRole('combobox').selectOption('user');
  await expect(card.getByRole('button', { name: 'Copy command' })).toHaveAttribute('data-command', "npx crewroom allow add 'Bash(npm run lint *)' --scope user");
  for (const s of ['s-shop', 's-blog']) await hook(request, { session_id: s, hook_event_name: 'UserPromptSubmit', prompt: 'ok', prompt_id: `pa-${s}` });
});

test('phase 4: cost tab shows the cache, start-up and hook health panels', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Cost' }).click();
  const body = page.locator('#cost-insights');
  await expect(page.locator('#cost-body')).not.toContainText('null'); // empty slots never print as text
  await expect(body.getByRole('heading', { name: 'Cache' })).toBeVisible();
  await expect(body).toContainText(/2 cache rebuilds, about \$0\.7\d more than warm reads would have cost/);
  await expect(body.getByRole('row', { name: /Payment retry/ })).toContainText('2');
  await expect(body.getByRole('heading', { name: 'Start-up context' })).toBeVisible();
  await expect(body.getByRole('heading', { name: 'Hook health' })).toBeVisible();
  await expect(body.getByRole('row', { name: /PostToolUse:Bash/ })).toContainText('1 (100%)');
});

test('phase 4 part B: prompt outcomes, hot files, sub-agent overlap and model right-sizing', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('row', { name: /Explore auth/ }).click();
  await expect(page.locator('#tl-extra')).toContainText('Explore #1 and Explore #2 read or searched the same 10 things');

  await page.locator('#tl-filter').selectOption('outcomes');
  const first = page.locator('#timeline li', { hasText: 'Find where login tokens are checked' });
  await expect(first).toContainText('25 requests · 553k tokens'); // 5 by the lead and 20 by the two explorers it started
  await expect(first).toContainText('1 file edited');
  await expect(first).toContainText('You followed up within 2 minutes');
  await expect(page.locator('#timeline li', { hasText: 'Only the API side' })).toContainText('1 request');

  await page.locator('#tl-filter').selectOption('hot');
  const hot = page.locator('#timeline li', { hasText: '/work/shop/src/a.ts' });
  await expect(hot).toContainText('5×'); // 3 lead reads + 2 explorers; the read after the edit is not counted
  await expect(hot).toContainText('by 3 agents');
  await hot.getByRole('button', { name: '/work/shop/src/a.ts' }).click();
  await expect(page.locator('#timeline')).toContainText('Calls on /work/shop/src/a.ts by every agent of this session (7)');

  await page.getByRole('tab', { name: 'Cost' }).click();
  const models = page.locator('#cost-insights');
  await expect(models.getByRole('heading', { name: 'Sub-agent models' })).toBeVisible();
  await expect(models.getByRole('row', { name: /^Explore opus/ })).toContainText('100%');
  await expect(models.getByRole('button', { name: 'Copy command' })).toHaveAttribute('data-command', 'npx crewroom agent model Explore sonnet --scope user');
});

for (const tab of ['Board', 'Inbox', 'Cost', 'Office']) {
  test(`no accessibility violations: ${tab}`, async ({ page }) => {
    await page.goto('/');
    await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
    await page.waitForTimeout(300);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  });
}

// ---------- phase 5: starting agents (fake CLI; no real tokens) ----------
const launchKey = () => readFileSync(join(HOME, 'launch-key-4871'), 'utf8').trim();

test('phase 5: without the launch key the page cannot start an agent, and pages refuse framing', async ({ page, request }) => {
  const res = await request.post('/api/runs', { headers: { 'x-crewroom-ui': '1' }, data: { folder: '/tmp', prompt: 'x', mode: 'settings', model: 'default' } });
  expect(res.status()).toBe(403);
  const html = await request.get('/');
  expect(html.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Start agent' })).toBeVisible(); // on in this test home
});

test('phase 5: start an agent, allow once and deny from the Inbox, follow up, stop all, see the actions', async ({ page }) => {
  await page.goto(`/#key=${launchKey()}`);
  await expect(page).toHaveURL(/\/$/); // the key leaves the address bar
  await page.getByRole('button', { name: 'Start agent' }).click();
  const dlg = page.getByRole('dialog', { name: 'Start a Claude Code agent' });
  await expect(dlg.getByRole('combobox', { name: 'Project folder' })).toContainText('work/demo');
  await expect(dlg).toContainText('never uses bypass or auto mode');
  await dlg.getByRole('textbox', { name: 'Prompt' }).fill('ASK to deploy, please');
  await dlg.getByRole('radio', { name: /Plan only/ }).check();
  await dlg.getByRole('button', { name: 'Start' }).click();
  await expect(dlg).toBeHidden();

  // The permission prompt arrives in Needs you, with the command head only.
  await page.getByRole('tab', { name: /Inbox/ }).click();
  const item = page.locator('#inbox-list .inbox-item', { hasText: 'started from crewroom' });
  await expect(item).toContainText('Bash: npm run deploy');
  await expect(item).not.toContainText('SECRET');
  await item.getByRole('button', { name: 'Allow once' }).click();
  await expect(item).toHaveCount(0);

  // The run shows on the Board, finished; the Timeline offers a follow-up.
  await page.getByRole('tab', { name: 'Board' }).click();
  const run = page.locator('#runs-list .run-item').first();
  await expect(run).toContainText('Finished');
  await expect(run).toContainText('plan only');
  await run.getByRole('button', { name: 'Show timeline' }).click();
  await expect(page.locator('#tl-run')).toContainText('Started from crewroom');
  await page.getByRole('textbox', { name: 'Follow-up for this agent' }).fill('ASK once more');
  await page.getByRole('button', { name: 'Send follow-up' }).click();
  await page.getByRole('tab', { name: /Inbox/ }).click();
  await item.getByRole('button', { name: 'Deny' }).click();
  await expect(item).toHaveCount(0);

  // A long run: Stop all from the header.
  await page.getByRole('tab', { name: 'Board' }).click();
  await page.getByRole('button', { name: 'Start agent' }).click();
  await dlg.getByRole('textbox', { name: 'Prompt' }).fill('LONG job');
  await dlg.getByRole('button', { name: 'Start' }).click();
  await expect(page.locator('#runs-list .run-item').first()).toContainText('Working');
  await expect(page.getByRole('button', { name: 'Stop: agent in work/demo' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Stop all agents' }).click();
  await expect(page.locator('#runs-list .run-item').first()).toContainText(/Stopped|Finished/, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Stop all agents' })).toBeHidden();

  // Every action is in the list; no prompt text.
  await page.getByRole('button', { name: 'Actions' }).click();
  const actions = page.getByRole('dialog', { name: 'What crewroom did' });
  for (const a of ['run.start', 'permission.allow', 'run.followup', 'permission.deny', 'run.stop_all', 'run.exit']) await expect(actions).toContainText(a);
  await expect(actions).not.toContainText('to deploy, please');
  const axe = await new AxeBuilder({ page }).include('#actions-dlg').analyze();
  expect(axe.violations).toEqual([]);
  await actions.getByRole('button', { name: 'Close' }).click();
});

test('phase 5: the start form has no accessibility violations', async ({ page }) => {
  await page.goto(`/#key=${launchKey()}`);
  await page.getByRole('button', { name: 'Start agent' }).click();
  await expect(page.getByRole('dialog', { name: 'Start a Claude Code agent' })).toBeVisible();
  const axe = await new AxeBuilder({ page }).include('#start-dlg').analyze();
  expect(axe.violations).toEqual([]);
  await page.keyboard.press('Escape');
});

test('phase 5 part B: a session waiting elsewhere is continued as a copy, never in place', async ({ page, request }) => {
  const demo = join(tmpdir(), 'crewroom-e2e', 'work', 'demo');
  const id = 'abcdabcd-1111-4222-8333-444455556666';
  await hook(request, { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: demo, prompt: 'publish the site', prompt_id: 'pb1' });
  await hook(request, { session_id: id, hook_event_name: 'PermissionRequest', cwd: demo, tool_name: 'Bash', tool_input: { command: 'npm run publish', description: 'Publish site' } });
  await page.goto(`/#key=${launchKey()}`);
  await page.getByRole('tab', { name: /Inbox/ }).click();
  const item = page.locator('#inbox-list .inbox-item', { hasText: 'Publish site' });
  await expect(item).toContainText('Answer this in the window where it is running.');
  await item.getByRole('button', { name: 'Continue as a copy' }).click();
  const dlg = page.getByRole('dialog', { name: /Continue as a copy/ });
  await expect(dlg).toBeVisible(); // first wait for it to open: a closed dialog would pass toBeHidden below
  await expect(page.locator('#start-folder')).toBeHidden();
  await dlg.getByRole('textbox', { name: 'Prompt' }).fill('Carry on from here');
  await dlg.getByRole('button', { name: 'Continue' }).click();
  await expect(dlg).toBeHidden();
  await expect(page.locator('#tl-run')).toContainText('Copy continued in crewroom');
  const runs = await (await request.get('/api/runs')).json();
  const copy = runs.list.find((r: any) => r.continued?.from === id);
  expect(copy.continued.copy).toBe(true);
  await expect.poll(async () => (await (await request.get('/api/runs')).json()).list.find((r: any) => r.id === copy.id).session).not.toBe(id);
  await hook(request, { session_id: id, hook_event_name: 'UserPromptSubmit', cwd: demo, prompt: 'ok', prompt_id: 'pb2' }); // clears the waiting item for later tests
});

test('setup: every-session cost, not used, TokenEconomizer, agent checks; no secrets; keyboard and axe', async ({ page, request }) => {
  const demo = join(tmpdir(), 'crewroom-e2e', 'work', 'demo');
  const api = await request.get(`/api/setup?project=${encodeURIComponent(demo)}`);
  expect(api.status()).toBe(200);
  const body = await api.text();
  expect(body).not.toContain(FAKE_SECRET);
  expect(body).not.toContain('PLUGINSECRET');
  expect((await request.get('/api/setup?project=%2Fetc')).status()).toBe(404); // only folders crewroom has seen

  await page.goto('/');
  const tab = page.getByRole('tab', { name: 'Setup' });
  await tab.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('combobox', { name: 'Project' }).selectOption(demo);
  const setup = page.locator('#setup-body');
  await expect(setup).toContainText('tokens are added to every session in this project');
  // unused-pack was never used here; lens-tools was (its skill), so only unused-pack is offered.
  const unused = setup.locator('li', { hasText: 'unused-pack' });
  await expect(unused).toContainText('~1,250 tokens every session');
  await expect(unused.getByRole('button', { name: 'Copy command' })).toHaveAttribute('data-command', 'claude plugin disable unused-pack@market');
  await expect(setup.locator('li', { hasText: 'lens-tools (plugin)' })).toHaveCount(0);
  // TokenEconomizer: its own status, with the pointer to review tool pruning.
  await expect(setup).toContainText('Tool pruning: propose');
  await expect(setup).toContainText('/tokeneconomizer:toolprune');
  await expect(setup).toContainText('catalog is stale');
  // The project agent: matched by name, with the typo flagged as text.
  const agent = setup.getByRole('row', { name: /code-reviewer/ });
  await expect(agent).toContainText('Did you mean "permissionMode"?');
  await expect(page.locator('body')).not.toContainText(FAKE_SECRET);
  const results = await new AxeBuilder({ page }).include('#setup').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
});
