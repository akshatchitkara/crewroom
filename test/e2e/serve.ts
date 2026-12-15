// Starts crewroom for end-to-end tests on synthetic transcripts with current
// timestamps, in a throwaway home and Claude config folder.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const E2E_ROOT = join(tmpdir(), 'crewroom-e2e');
export const E2E_HOME = join(E2E_ROOT, 'home');
export const E2E_PORT = 4871;
export const FAKE_SECRET = 'sk-ant-api03-' + 'E2E'.repeat(12);

const claudeDir = join(E2E_ROOT, 'claude');
rmSync(E2E_ROOT, { recursive: true, force: true });
const now = Date.now();
const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
const line = (o: object) => JSON.stringify(o);

function session(project: string, id: string, records: object[]) {
  const dir = join(claudeDir, 'projects', project.replace(/\//g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), records.map(line).join('\n') + '\n');
  return dir;
}
const base = (id: string, cwd: string, ts: string) => ({ sessionId: id, cwd, gitBranch: 'main', version: '2.1.346', entrypoint: 'cli', timestamp: ts });

const shop = '/work/shop';
const dir = session(shop, 's-shop', [
  { type: 'custom-title', sessionId: 's-shop', customTitle: 'Checkout redesign' },
  { ...base('s-shop', shop, at(120)), type: 'user', uuid: 'u1', promptId: 'p1', message: { content: `Fix the checkout bug. Test key: ${FAKE_SECRET}` } },
  { ...base('s-shop', shop, at(110)), type: 'assistant', uuid: 'a1', requestId: 'r1', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 50000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run unit tests' } }] } },
  { ...base('s-shop', shop, at(100)), type: 'user', uuid: 'u2', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: ' Tests  12 passed | 1 failed (13)' }] } },
  { ...base('s-shop', shop, at(90)), type: 'attachment', uuid: 'h1', attachment: { type: 'hook_success', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Bash', exitCode: 2, durationMs: 31 } },
  { type: 'cost-state', sessionId: 's-shop', totalCostUSD: 1.25, modelUsage: { 'claude-opus-5-5': { costUSD: 1.25 } } },
]);
const sub = join(dir, 's-shop', 'subagents');
mkdirSync(sub, { recursive: true });
writeFileSync(join(sub, 'agent-tester1.meta.json'), line({ agentType: 'tester', description: 'run e2e', finished: false }));
writeFileSync(join(sub, 'agent-tester1.jsonl'), [
  { ...base('s-shop', shop, at(5)), type: 'assistant', uuid: 'sa1', agentId: 'tester1', message: { id: 'sm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', id: 'st1', name: 'Read', input: { file_path: '/work/shop/src/cart.ts' } }] } },
].map(line).join('\n') + '\n');

// Phase 4: a session that compacts, rebuilds its cache twice, fails the same command
// three times, wakes up with nobody asking, and edits a file another session edits.
const opus = (id: string, u: object, content: object[] = []) => ({ id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...u }, content });
const failRun = (n: number, secondsAgo: number) => [
  { ...base('s-loop', shop, at(secondsAgo)), type: 'assistant', uuid: `la${n}`, requestId: `lr${n}`, message: { id: `lm${n}`, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `lt${n}`, name: 'Bash', input: { command: 'npm run test:payments', description: 'Run payment tests' } }] } },
  { ...base('s-loop', shop, at(secondsAgo - 1)), type: 'user', uuid: `lu${n}`, toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: `lt${n}`, is_error: true, content: 'Error: exit code 1' }] } },
];
session(shop, 's-loop', [
  { type: 'custom-title', sessionId: 's-loop', customTitle: 'Payment retry' },
  { ...base('s-loop', shop, at(400)), type: 'user', uuid: 'lp1', promptId: 'lpp1', message: { content: 'Add retries to the payment client' } },
  { ...base('s-loop', shop, at(399)), type: 'assistant', uuid: 'l1', requestId: 'r1', message: opus('m1', { cache_creation_input_tokens: 120000 }) },
  { ...base('s-loop', shop, at(398)), type: 'assistant', uuid: 'l2', requestId: 'r2', message: opus('m2', { cache_read_input_tokens: 120000 }) },
  { ...base('s-loop', shop, at(397)), type: 'system', subtype: 'compact_boundary', uuid: 'lc1', content: 'summary text never read', compactMetadata: { trigger: 'auto', preTokens: 262000, postTokens: 31000, durationMs: 9000 } },
  { ...base('s-loop', shop, at(396)), type: 'assistant', uuid: 'l3', requestId: 'r3', message: opus('m3', { cache_creation_input_tokens: 31000 }) },
  ...failRun(1, 390), ...failRun(2, 388), ...failRun(3, 386),
  { ...base('s-loop', shop, at(20)), type: 'assistant', uuid: 'l4', requestId: 'r4', message: opus('m4', { cache_creation_input_tokens: 125000 }, [{ type: 'tool_use', id: 'le1', name: 'Edit', input: { file_path: '/work/shop/src/cart.ts', old_string: 'a', new_string: 'b' } }]) },
]);
// The checkout session edits the same file in the same folder: an edit conflict.
session(shop, 's-shop-edit', [
  { type: 'custom-title', sessionId: 's-shop-edit', customTitle: 'Cart cleanup' },
  { ...base('s-shop-edit', shop, at(15)), type: 'assistant', uuid: 'ce1', requestId: 'cr1', message: { id: 'cm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'cet1', name: 'Write', input: { file_path: '/work/shop/src/cart.ts', content: 'x' } }] } },
]);

// Phase 4 part B: two Explore sub-agents read the same files, the lead re-reads one,
// and the second prompt follows the first within 2 minutes.
const use = (id: string, read: number, write = 0) => ({ id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: read, cache_creation_input_tokens: write } });
const readTool = (id: string, file: string) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: file } });
const exDir = session(shop, 's-explore', [
  { type: 'custom-title', sessionId: 's-explore', customTitle: 'Explore auth' },
  { ...base('s-explore', shop, at(300)), type: 'user', uuid: 'xp1', promptId: 'xpp1', message: { content: 'Find where login tokens are checked' } },
  { ...base('s-explore', shop, at(299)), type: 'assistant', uuid: 'x1', requestId: 'xr1', message: { ...use('xm1', 0, 30000), content: [readTool('xt1', '/work/shop/src/a.ts')] } },
  { ...base('s-explore', shop, at(298)), type: 'assistant', uuid: 'x2', requestId: 'xr2', message: { ...use('xm2', 30000), content: [readTool('xt2', '/work/shop/src/a.ts')] } },
  { ...base('s-explore', shop, at(297)), type: 'assistant', uuid: 'x3', requestId: 'xr3', message: { ...use('xm3', 30000), content: [readTool('xt3', '/work/shop/src/a.ts')] } },
  { ...base('s-explore', shop, at(296)), type: 'assistant', uuid: 'x4', requestId: 'xr4', message: { ...use('xm4', 30000), content: [{ type: 'tool_use', id: 'xt4', name: 'Edit', input: { file_path: '/work/shop/src/a.ts', old_string: 'a', new_string: 'b' } }] } },
  { ...base('s-explore', shop, at(295)), type: 'assistant', uuid: 'x5', requestId: 'xr5', message: { ...use('xm5', 30000), content: [readTool('xt5', '/work/shop/src/a.ts')] } },
  { ...base('s-explore', shop, at(240)), type: 'user', uuid: 'xp2', promptId: 'xpp2', message: { content: 'Only the API side, please' } },
  { ...base('s-explore', shop, at(239)), type: 'assistant', uuid: 'x6', requestId: 'xr6', message: use('xm6', 30000) },
]);
const exSub = join(exDir, 's-explore', 'subagents');
mkdirSync(exSub, { recursive: true });
for (const [k, id] of [[1, 'ex1'], [2, 'ex2']] as const) {
  writeFileSync(join(exSub, `agent-${id}.meta.json`), line({ agentType: 'Explore', description: 'find token checks', finished: true }));
  const tools = [...['a', 'b', 'c', 'd', 'e', 'f'].map((f, i) => readTool(`${id}r${i}`, `/work/shop/src/${f}.ts`)), ...['token', 'login', 'verify', 'jwt'].map((p, i) => ({ type: 'tool_use', id: `${id}g${i}`, name: 'Grep', input: { pattern: p } }))];
  writeFileSync(join(exSub, `agent-${id}.jsonl`), tools.map((t, i) => line({ ...base('s-explore', shop, at(290 - k * 12 - i)), type: 'assistant', uuid: `${id}u${i}`, agentId: id, requestId: `${id}q${i}`, message: { ...use(`${id}m${i}`, i ? 20000 : 0, i ? 0 : 20000), content: [t] } })).join('\n') + '\n');
}
// A user-level agent file, so the model suggestion can offer its command. Its file name differs from its
// name: line, as Claude Code allows (phase 6: matched by name).
mkdirSync(join(claudeDir, 'agents'), { recursive: true });
writeFileSync(join(claudeDir, 'agents', 'finder.md'), '---\nname: Explore\ndescription: Finds things\nmodel: opus\n---\nExplore the code.\n');

session('/work/blog', 's-blog', [
  { type: 'ai-title', sessionId: 's-blog', aiTitle: 'Blog post draft' },
  { ...base('s-blog', '/work/blog', at(30)), type: 'user', uuid: 'b1', promptId: 'bp1', message: { content: 'Write the launch post' } },
]);

// Codex CLI (experimental): one rollout file, as Codex writes it.
const codexDir = join(E2E_ROOT, 'codex');
const rolloutDir = join(codexDir, 'sessions', '2026', '12', '15');
mkdirSync(rolloutDir, { recursive: true });
writeFileSync(join(rolloutDir, 'rollout-2026-12-15T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl'), [
  { timestamp: at(60), type: 'session_meta', payload: { id: 'cx-api', session_id: 'cx-api', cwd: '/work/api', cli_version: '0.200.0', git: { branch: 'main' } } },
  { timestamp: at(59), type: 'turn_context', payload: { cwd: '/work/api', model: 'gpt-5.5' } },
  { timestamp: at(58), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add rate limiting to the API' }] } },
  { timestamp: at(57), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }), call_id: 'c1' } },
].map(line).join('\n') + '\n');

// GitHub Copilot CLI (experimental): one session folder.
const copilotDir = join(E2E_ROOT, 'copilot');
const copilotSession = join(copilotDir, 'session-state', 'cp-web');
mkdirSync(copilotSession, { recursive: true });
writeFileSync(join(copilotSession, 'workspace.yaml'), 'cwd: /work/web\nbranch: dev\n');
writeFileSync(join(copilotSession, 'events.jsonl'), [
  { type: 'session.start', id: 'e0', timestamp: at(50), data: { sessionId: 'cp-web' } },
  { type: 'user.message', id: 'e1', timestamp: at(49), data: { content: 'Fix the navbar on mobile' } },
].map(line).join('\n') + '\n');

// Phase 5: a real folder the owner used two hours ago (known, but not active), and starting
// agents switched on with the fake CLI, so no test ever spends real tokens.
export const DEMO_DIR = join(E2E_ROOT, 'work', 'demo');
mkdirSync(DEMO_DIR, { recursive: true });
session(DEMO_DIR, 's-demo', [
  { ...base('s-demo', DEMO_DIR, at(7200)), type: 'user', uuid: 'd1', promptId: 'dp1', message: { content: 'Set up the demo' } },
  // Phase 6: the demo used one plugin's skill, so the other plugin shows as not used.
  { ...base('s-demo', DEMO_DIR, at(7190)), type: 'assistant', uuid: 'd2', requestId: 'dr2', message: { id: 'dm2', model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', id: 'dt2', name: 'Skill', input: { skill: 'lens-tools:check' } }] } },
]);
// Phase 6: a project agent with a typo'd field, and an MCP server whose settings hold a secret.
mkdirSync(join(DEMO_DIR, '.claude', 'agents'), { recursive: true });
writeFileSync(join(DEMO_DIR, '.claude', 'agents', 'review.md'), `---\nname: code-reviewer\ndescription: Reviews code\npermission_mode: plan\ntools: Read, Grep\n---\nNever show this body ${FAKE_SECRET}\n`);
writeFileSync(join(DEMO_DIR, '.mcp.json'), JSON.stringify({ mcpServers: { lensdb: { command: 'lensdb', env: { KEY: FAKE_SECRET } } } }));
mkdirSync(E2E_HOME, { recursive: true });
writeFileSync(join(E2E_HOME, 'config.json'), JSON.stringify({ runs: { enabled: true, claudePath: join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs') } }));

process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.CODEX_HOME = codexDir;
process.env.COPILOT_HOME = copilotDir;
const { startApp } = await import('../../src/app.ts');
const { claudeCode } = await import('../../src/adapters/claude-code/index.ts');
const { codex } = await import('../../src/adapters/codex/index.ts');
const { copilot } = await import('../../src/adapters/copilot/index.ts');
const app = await startApp({ port: E2E_PORT, home: E2E_HOME, backfillHours: 24, adapters: [claudeCode, codex, copilot], teBin: join(import.meta.dirname, '..', 'fixtures', 'fake-te.mjs') });
console.log(`e2e server ${app.url}`);
