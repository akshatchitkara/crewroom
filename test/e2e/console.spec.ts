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
  await expect(page.getByRole('button', { name: 'Copy resume command' })).toBeVisible();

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

for (const tab of ['Board', 'Inbox', 'Cost', 'Office']) {
  test(`no accessibility violations: ${tab}`, async ({ page }) => {
    await page.goto('/');
    await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
    await page.waitForTimeout(300);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  });
}
