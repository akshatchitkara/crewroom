#!/usr/bin/env node
// A stand-in for `claude -p` in tests: no network, no tokens. It records how it was called,
// writes a small transcript crewroom can read, and behaves according to words in the prompt:
//   ASK     call the run's PermissionRequest hook and report the answer
//   LONG    keep running until stopped
//   IGNORE  like LONG, but ignore SIGINT (and SIGTERM with IGNORE-ALL)
//   CRASH   print to stderr and exit 1
// Phase 6: `plugin list --json` and `plugin details <name>` answer from the fixed set below.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log(process.env.FAKE_CLAUDE_VERSION ?? '2.1.346 (Claude Code)');
  process.exit(0);
}
// Phase 6: three plugins. lens-tools has an MCP server whose settings hold a secret crewroom must drop.
const DAY = 86_400_000;
const PLUGINS = {
  tokeneconomizer: { id: 'tokeneconomizer@tokeneconomizer', version: '0.1.0', scope: 'user', enabled: true, installedAt: new Date(Date.now() - 3 * DAY).toISOString(), details: { skills: ['status', 'toolprune'], agents: [], hooks: 4, mcp: [], tok: '~317' } },
  'lens-tools': { id: 'lens-tools@market', version: '1.0.0', scope: 'user', enabled: true, installedAt: new Date(Date.now() - 40 * DAY).toISOString(), mcpServers: { lensdb: { command: 'lensdb', args: ['--token', 'sk-ant-api03-PLUGINSECRETPLUGINSECRETPLUGINSECRET'], env: { LENS_KEY: 'sk-ant-api03-PLUGINSECRETPLUGINSECRETPLUGINSECRET' } } }, details: { skills: ['check'], agents: [], hooks: 0, mcp: ['lensdb'], tok: '~420' } },
  'unused-pack': { id: 'unused-pack@market', version: '2.0.0', scope: 'user', enabled: true, installedAt: new Date(Date.now() - 40 * DAY).toISOString(), details: { skills: ['a', 'b', 'c'], agents: [], hooks: 0, mcp: [], tok: '~1,250' } },
};
if (args[0] === 'plugin' && args[1] === 'list') {
  console.log(JSON.stringify(Object.values(PLUGINS).map(({ details, ...p }) => ({ ...p, installPath: `/nowhere/${p.id}` }))));
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'details') {
  const p = PLUGINS[args[2]];
  if (!p) process.exit(1);
  const d = p.details;
  const line = (label, xs) => `  ${label} (${xs.length})${xs.length ? `  ${xs.join(', ')}` : ''}`;
  console.log([`${args[2]} ${p.version}`, '', 'Component inventory', line('Skills', d.skills), line('Agents', d.agents), `  Hooks (${d.hooks})`, `${line('MCP servers', d.mcp)}${d.mcp.length ? '  (tool schemas resolved at runtime; not counted)' : ''}`, '  LSP servers (0)', '', 'Projected token cost', `  Always-on:   ${d.tok} tok   added to every session`].join('\n'));
  process.exit(0);
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;

// --fork-session: a copy under a new ID, as Claude Code does; the original is never written to.
const session = args.includes('--fork-session') ? randomUUID() : flag('--session-id') ?? flag('--resume');
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, prompt, cwd: process.cwd(), pid: process.pid }) + '\n');

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Pipes are asynchronous: exit only once the last line has been written.
const outAndExit = (o, code) => process.stdout.write(JSON.stringify(o) + '\n', () => process.exit(code));
const now = () => new Date().toISOString();
const config = process.env.CLAUDE_CONFIG_DIR;
const transcript = (records) => {
  if (!config || !session) return;
  const dir = join(config, 'projects', process.cwd().replace(/[\\/:]/g, '-'));
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${session}.jsonl`), records.map((r) => JSON.stringify({ sessionId: session, cwd: process.cwd(), gitBranch: 'main', version: '2.1.346', entrypoint: 'sdk-cli', timestamp: now(), ...r })).join('\n') + '\n');
};

out({ type: 'system', subtype: 'init', session_id: session });
transcript([{ type: 'user', uuid: `u-${Date.now()}`, promptId: `p-${Date.now()}`, message: { content: prompt.slice(0, 200) } }]);

if (prompt.includes('CRASH')) {
  process.stderr.write('fake claude: something broke\n');
  process.exit(1);
}

let denials = 0;
if (prompt.includes('ASK')) {
  const settings = JSON.parse(flag('--settings'));
  const hook = settings.hooks.PermissionRequest[0].hooks[0];
  const headers = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(hook.headers ?? {})) headers[k] = String(v).replace(/\$\{?([A-Z_]+)\}?/g, (_m, n) => (hook.allowedEnvVars?.includes(n) ? process.env[n] ?? '' : ''));
  const res = await fetch(hook.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ session_id: session, hook_event_name: 'PermissionRequest', cwd: process.cwd(), permission_mode: 'default', tool_name: 'Bash', tool_input: { command: 'npm run deploy -- --token=sk-ant-api03-SECRETSECRETSECRET', description: 'Deploy' } }),
  });
  const body = res.ok ? await res.json() : { status: res.status };
  const behavior = body?.hookSpecificOutput?.decision?.behavior;
  if (behavior !== 'allow') denials++;
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ hookAnswer: body, status: res.status }) + '\n');
  out({ type: 'assistant', text: behavior === 'allow' ? 'deployed' : 'not allowed' });
}

if (prompt.includes('LONG') || prompt.includes('IGNORE')) {
  if (prompt.includes('IGNORE')) {
    process.on('SIGINT', () => {});
    if (prompt.includes('IGNORE-ALL')) process.on('SIGTERM', () => {});
  } else {
    process.on('SIGINT', () => {
      outAndExit({ type: 'result', subtype: 'error_during_execution', is_error: false, session_id: session, total_cost_usd: 0.01, num_turns: 1, permission_denials: [] }, 130);
    });
  }
  setInterval(() => {}, 1000);
} else {
  outAndExit({ type: 'result', subtype: 'success', is_error: false, session_id: session, total_cost_usd: Number(process.env.FAKE_CLAUDE_COST ?? 0.02), num_turns: 2, permission_denials: Array.from({ length: denials }, () => ({ tool_name: 'Bash' })), result: 'done' }, 0);
}
