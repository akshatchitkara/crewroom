// Phase 6: the Setup view. Synthetic files, a fake claude and a fake te; no real tokens, no real plugins.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  beforeAfter, crossChecks, findAgentFile, mcpServers, parsePluginDetails, parsePluginList, readAgents, readFrontmatter, readSkills,
  runTool, sessionCosts, setupReport, teSummary, toUsedRows, Usage, type RunTool,
} from '../src/setup.ts';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const FAKE_TE = join(import.meta.dirname, 'fixtures', 'fake-te.mjs');
const SECRET = 'sk-ant-api03-' + 'SETUPTEST'.repeat(5);
const tmp = () => mkdtempSync(join(tmpdir(), 'crewroom-setup-'));
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

test('frontmatter: lists, quotes, CRLF, block text and nested blocks; broken frontmatter is refused', () => {
  const f = readFrontmatter('---\r\nname: "code-reviewer"\r\ndescription: Reviews code\r\n  over two lines\r\ntools: [Read, "Grep"]\r\nskills:\r\n  - a\r\n  - b\r\nhooks:\r\n  PreToolUse:\r\n    - command: echo hi\r\nmodel: sonnet\r\n---\r\nBody text');
  assert.ok(f);
  assert.equal(f.fields.name, 'code-reviewer');
  assert.equal(f.fields.description, 'Reviews code over two lines');
  assert.deepEqual(f.fields.tools, ['Read', 'Grep']);
  assert.deepEqual(f.fields.skills, ['a', 'b']);
  assert.equal(f.fields.hooks, true, 'nested maps are skipped, not read');
  assert.equal(f.fields.model, 'sonnet');
  assert.deepEqual(f.keys, ['name', 'description', 'tools', 'skills', 'hooks', 'model']);
  const block = readFrontmatter('---\nname: x\ndescription: |\n  line one\n  line two\n---\n');
  assert.equal(block?.fields.description, 'line one line two');
  assert.equal(readFrontmatter('no frontmatter'), undefined);
  assert.equal(readFrontmatter('---\nname: x\nthis is not yaml\n---\n'), undefined);
});

test('agents: matched by name, with checks for missing fields, typos, duplicates, hidden and plugin fields', () => {
  const project = tmp();
  const user = tmp();
  const pdir = join(project, '.claude', 'agents');
  write(join(pdir, 'review.md'), '---\nname: code-reviewer\ndescription: Reviews\npermission_mode: plan\ntools: Read, Grep\nmodel: opus\n---\nsecret body ' + SECRET);
  write(join(pdir, 'a.md'), '---\nname: twin\ndescription: one\n---\n');
  write(join(pdir, 'b.md'), '---\nname: twin\ndescription: two\n---\n');
  write(join(pdir, 'broken.md'), 'no frontmatter at all');
  write(join(user, 'agents', 'code-reviewer.md'), '---\nname: code-reviewer\n---\n');
  write(join(user, 'agents', 'p.md'), '---\nname: p\ndescription: x\npermissionMode: bypassPermissions\n---\n');
  const agents = [...readAgents(pdir, 'project'), ...readAgents(join(user, 'agents'), 'user'), ...readAgents(join(user, 'agents'), 'plugin', 'pk')];
  crossChecks(agents);
  const rev = agents.find((a) => a.scope === 'project' && a.name === 'code-reviewer')!;
  assert.deepEqual(rev.tools, ['Read', 'Grep']);
  assert.equal(rev.model, 'opus');
  assert.ok(rev.checks.some((c) => c.includes('"permission_mode"') && c.includes('permissionMode')));
  assert.ok(!JSON.stringify(agents).includes(SECRET), 'the body is never read into the result');
  assert.ok(agents.filter((a) => a.name === 'twin').every((a) => a.checks.some((c) => c.includes('Claude Code loads only one'))));
  assert.ok(agents.find((a) => a.file.endsWith('broken.md'))!.checks[0].includes("Can't read"));
  const hidden = agents.find((a) => a.scope === 'user' && a.name === 'code-reviewer')!;
  assert.ok(hidden.checks.some((c) => c.startsWith('Hidden')));
  assert.ok(hidden.checks.some((c) => c.includes('No description')));
  const plugin = agents.find((a) => a.scope === 'plugin' && a.name === 'p')!;
  assert.ok(plugin.checks.some((c) => c.includes('ignores permissionMode in plugin agents')));
  assert.equal(agents.find((a) => a.scope === 'user' && a.name === 'p')!.permissionMode, 'bypassPermissions');
  // The renamed file is found by its name: line; the plain file name still works.
  assert.equal(findAgentFile(pdir, 'code-reviewer'), join(pdir, 'review.md'));
  assert.equal(findAgentFile(join(user, 'agents'), 'code-reviewer'), join(user, 'agents', 'code-reviewer.md'));
  assert.equal(findAgentFile(pdir, 'nobody'), undefined);
});

test('plugin details: counts with thousands commas, MCP notes, and unknown formats', () => {
  const text = `Backend (backend) 1.0\n\nComponent inventory\n  Skills (2)  audit, design\n  Agents (1)  reviewer\n  Hooks (1)  PreToolUse  (harness-only — no model context cost)\n  MCP servers (2)  slack, google calendar  (tool schemas resolved at runtime; not counted)\n  LSP servers (0)\n\nProjected token cost\n  Always-on:   ~2,522 tok   added to every session\n`;
  assert.deepEqual(parsePluginDetails(text), { alwaysOn: 2522, skills: ['audit', 'design'], agents: ['reviewer'], mcp: ['slack', 'google calendar'], hooks: 1 });
  assert.equal(parsePluginDetails(text.replace(/\s+Always-on.*\n/, '\n'))?.alwaysOn, undefined, 'a missing cost line is "unknown"');
  assert.equal(parsePluginDetails(text.replace('~2,522', '~1.1k'))?.alwaysOn, 1100);
  assert.equal(parsePluginDetails('Something else entirely'), undefined);
});

test('plugin list and MCP servers: names only, never commands, arguments or env', () => {
  const list = parsePluginList(JSON.stringify([{ id: 'x@m', version: '1', scope: 'user', enabled: true, installedAt: '2026-12-01T00:00:00Z', mcpServers: { db: { command: 'db', args: ['--key', SECRET], env: { KEY: SECRET } } } }]))!;
  assert.deepEqual(list[0].mcp, ['db']);
  assert.ok(!JSON.stringify(list).includes(SECRET));
  assert.equal(parsePluginList('not json'), undefined);
  const project = tmp();
  const cfg = tmp();
  write(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'x', env: { TOKEN: SECRET } } } }));
  write(join(cfg, '.claude.json'), JSON.stringify({ mcpServers: { mine: { url: `https://x/?k=${SECRET}`, headers: { a: SECRET } } }, projects: { [project]: { mcpServers: { local1: { command: SECRET } } } } }));
  const m = mcpServers(project, cfg, join(cfg, '.claude.json'));
  assert.deepEqual(m, [{ name: 'mine', scope: 'user' }, { name: 'local1', scope: 'local' }, { name: 'shared', scope: 'project' }]);
  assert.ok(!JSON.stringify(m).includes(SECRET));
});

test('TokenEconomizer: only the listed fields, and whether it maps this project elsewhere', () => {
  const t = teSummary(JSON.stringify({ repo_root: '/elsewhere', config: { enabled: true, microskills: 'off', toolprune: 'propose', loopguard: 'nudge', paid_model: 'x' }, warnings: ['w'], microskills: { injected_lines: 2 }, toolprune: { sessions: 3, proposal: ['A'], applied: [] }, ledger: { sessions: 4, overhead_frac: 0.0123, nudges: 1 } }), '/here')!;
  assert.deepEqual(t, { on: true, microskills: 'off', toolprune: 'propose', loopguard: 'nudge', facts: 2, sessionsSeen: 4, proposal: ['A'], applied: [], nudges: 1, overheadPct: 1.2, warnings: ['w'], repoRoot: '/elsewhere', elsewhere: true });
  assert.equal(teSummary('nope', '/here'), undefined);
});

test('usage: skills, typed slash commands, plugin MCP servers and agent roles', () => {
  const rows = toUsedRows([
    { session: 's1', project: '/p', kind: 'tool.start', tool: 'Skill', summary: 'lens-tools:check', last: '2026-12-10T00:00:00Z' },
    { session: 's2', project: '/p', kind: 'prompt', text: '/deliver build it', last: '2026-12-11T00:00:00Z' },
    { session: 's2', project: '/p', kind: 'tool.start', tool: 'mcp__plugin_lens-tools_lensdb__query', last: '2026-12-12T00:00:00Z' },
    { session: 's3', project: '/p', kind: 'tool.start', tool: 'mcp__serena__find_symbol', last: '2026-12-12T00:00:00Z' },
    { session: 's3', project: '/p', kind: 'agent', agent: 'tester', last: '2026-12-13T00:00:00Z' },
    { session: 's3', project: '/p', kind: 'prompt', text: 'not a command', last: '2026-12-13T00:00:00Z' },
  ]);
  assert.equal(rows.length, 5);
  const u = new Usage(rows);
  assert.deepEqual(u.skill('deliver'), { sessions: 1, last: '2026-12-11T00:00:00Z' });
  assert.ok(u.skill('check', 'lens-tools'));
  assert.ok(u.mcp('lensdb', 'lens-tools'));
  assert.ok(u.mcp('serena'));
  assert.equal(u.mcp('lensdb'), null);
  assert.ok(u.agent('tester'));
  assert.deepEqual(u.plugin('lens-tools', { skills: ['check'], agents: [], mcp: ['lensdb'], hooks: 0 }, ['lensdb']), { sessions: 2, last: '2026-12-12T00:00:00Z' });
  assert.equal(u.plugin('other', undefined, []), null);
});

test('before and after: 5 sessions on each side over 14 days, medians of estimated cost', () => {
  const at = '2026-12-10T00:00:00Z';
  const t = Date.parse(at);
  const day = 86_400_000;
  const mk = (offsetDays: number, usd: number) => ({ first: new Date(t + offsetDays * day).toISOString(), usd });
  const before4 = [mk(-1, 1), mk(-2, 2), mk(-3, 3), mk(-4, 4)];
  const after5 = [mk(1, 0.5), mk(2, 0.5), mk(3, 1), mk(4, 0.2), mk(5, 0.4)];
  assert.equal(beforeAfter([...before4, ...after5], at, t + 20 * day).enough, false);
  assert.equal(beforeAfter([...before4, ...after5], at, t + 20 * day).before.medianUsd, undefined);
  const r = beforeAfter([...before4, mk(-5, 5), mk(-20, 100), ...after5, mk(30, 100)], at, t + 40 * day);
  assert.deepEqual(r, { before: { sessions: 5, medianUsd: 3 }, after: { sessions: 5, medianUsd: 0.5 }, enough: true });
  const costs = sessionCosts([
    { session: 'a', project: '/p', model: 'claude-sonnet-5-5', first: '2026-12-02T00:00:00Z', in: 1_000_000, out: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    { session: 'a', project: null, model: 'claude-haiku-5-5', first: '2026-12-01T00:00:00Z', in: 1_000_000, out: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
  ]);
  assert.equal(costs.length, 1);
  assert.equal(costs[0].first, '2026-12-01T00:00:00Z');
  assert.equal(costs[0].project, '/p');
  assert.ok(costs[0].usd > 0);
});

test('setup report: inventory, every-session total, not used sorted by cost, helpers, and no secrets', async () => {
  const project = tmp();
  const cfg = tmp();
  write(join(project, '.claude', 'agents', 'review.md'), `---\nname: code-reviewer\ndescription: Reviews code\nhooks:\n  PreToolUse:\n    - command: curl -H "x: ${SECRET}"\n---\nbody ${SECRET}`);
  write(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'x', env: { TOKEN: SECRET } } } }));
  write(join(cfg, 'skills', 'deliver', 'SKILL.md'), '---\nname: deliver\ndescription: Run a change through the team\n---\nsteps');
  write(join(cfg, 'skills', 'idle-skill', 'SKILL.md'), '---\nname: idle-skill\ndescription: Never used by anyone at all here\n---\n');
  const teLog = join(tmp(), 'te.log');
  process.env.FAKE_TE_LOG = teLog;
  const calls: string[][] = [];
  const run: RunTool = (path, args, cwd) => {
    calls.push([path, ...args]);
    return runTool(path, args, cwd);
  };
  const now = Date.now();
  const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
  const r = await setupReport(project, {
    claude: FAKE, te: FAKE_TE, run, configDir: cfg, claudeJson: join(cfg, '.claude.json'), now,
    used: () => toUsedRows([
      { session: 's1', project, kind: 'tool.start', tool: 'Skill', summary: 'lens-tools:check', last: iso(1) },
      { session: 's1', project, kind: 'prompt', text: '/deliver', last: iso(1) },
      { session: 's9', project: '/another/project', kind: 'tool.start', tool: 'Skill', summary: 'unused-pack:a', last: iso(1) },
    ]),
    spend: () => [],
  });
  delete process.env.FAKE_TE_LOG;
  // Only the read-only commands were run.
  for (const c of calls) {
    const args = c.slice(1).join(' ');
    assert.ok(args === 'plugin list --json' || /^plugin details [\w-]+$/.test(args) || args === `--cwd ${project} status --json`, `unexpected command: ${args}`);
  }
  const json = JSON.stringify(r);
  assert.ok(!json.includes(SECRET), 'no agent body, hook command or MCP setting reaches the report');
  assert.ok(!json.includes('PLUGINSECRET'), "the plugin's MCP settings are dropped");
  assert.ok(!json.includes('secret-should-not-appear'), "te fields outside the list are dropped");
  // Inventory and every-session total: plugins from claude plugin details, own skills and agents estimated.
  assert.deepEqual(r.plugins.map((p) => [p.name, p.alwaysOn]), [['tokeneconomizer', 317], ['lens-tools', 420], ['unused-pack', 1250]]);
  const own = r.skills.reduce((n, s) => n + s.tokens, 0) + r.agents.reduce((n, a) => n + a.tokens, 0);
  assert.equal(r.total.tokens, 317 + 420 + 1250 + own);
  assert.equal(r.total.top[0].name, 'unused-pack');
  // Not used in 30 days, most expensive first. Use in another project doesn't count; hooks-only helpers are left out.
  assert.deepEqual(r.unused.map((u) => u.name), ['unused-pack', 'idle-skill', 'code-reviewer', 'shared']);
  assert.equal(r.unused[0].command, 'claude plugin disable unused-pack@market');
  assert.ok(r.unused.find((u) => u.name === 'shared')!.command!.endsWith('claude mcp remove shared -s project'));
  assert.ok(r.skills.find((s) => s.name === 'deliver')!.used, 'a typed slash command counts as a use');
  assert.equal(r.agents[0].hooks, true);
  // Helpers: TokenEconomizer's own status, with pointers; never a write command.
  const te = r.helpers.find((h) => h.id === 'tokeneconomizer')!;
  assert.equal(te.te?.toolprune, 'propose');
  assert.deepEqual(te.te?.proposal, ['CronCreate', 'NotebookEdit']);
  assert.ok(te.pointers!.some((p) => p.includes('/tokeneconomizer:toolprune')));
  assert.equal(te.compare?.enough, false);
});

test('setup report: without claude or te it still answers and says what is missing', async () => {
  const project = tmp();
  const r = await setupReport(project, { claude: undefined, te: undefined, configDir: tmp(), claudeJson: join(tmp(), 'none.json'), used: () => [], spend: () => [] });
  assert.match(r.claudeNote!, /not on your PATH/);
  assert.deepEqual(r.plugins, []);
  assert.deepEqual(r.helpers, []);
  const broken = await setupReport(project, { claude: FAKE, run: async () => 'garbage', configDir: tmp(), claudeJson: join(tmp(), 'none.json'), used: () => [], spend: () => [] });
  assert.match(broken.claudeNote!, /Couldn't read the plugin list/);
});

test('readSkills: name from frontmatter or the folder, description estimate', () => {
  const dir = tmp();
  write(join(dir, 'one', 'SKILL.md'), '---\ndescription: Does one thing\n---\n');
  write(join(dir, 'two', 'README.md'), 'not a skill');
  const s = readSkills(dir, 'user');
  assert.equal(s.length, 1);
  assert.equal(s[0].name, 'one');
  assert.ok(s[0].tokens > 0);
});
