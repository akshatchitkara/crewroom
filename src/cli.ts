#!/usr/bin/env node
// crewroom command line.
//   crewroom [--port N] [--no-open]          start the console
//   crewroom import                          read all history into the local database
//   crewroom hooks install [--tool claude|codex|copilot] [--scope user|project] [--yes] [--port N]
//   crewroom hooks remove  [--tool claude|codex|copilot] [--scope user|project] [--yes]
//   crewroom allow add|remove '<rule>' [--scope local|project|user] [--yes]
//   crewroom agent model <role> <model> [--scope project|user] [--yes]
//   crewroom setup [--project <path>]             what is installed, its cost per session, what is used (phase 6, read-only)
//   crewroom runs on|off|limits|stop-all          starting agents from the page (phase 5, opt-in)
//   crewroom audit [--days N]                     what crewroom itself did
//   crewroom open                                 open the console with its launch key
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { claudeCode } from './adapters/claude-code/index.ts';
import { CODEX_HOOK_EVENTS } from './adapters/codex/hooks.ts';
import { codex, codexHome } from './adapters/codex/index.ts';
import { COPILOT_HOOK_EVENTS } from './adapters/copilot/hooks.ts';
import { copilot, copilotHome } from './adapters/copilot/index.ts';
import { startApp } from './app.ts';
import { MODEL_VALUE, ROLE_FILE, withAgentModel } from './agent-file.ts';
import { findAgentFile, setupReport, tePath, toUsedRows, type SetupReport } from './setup.ts';
import { isNarrowRule } from './core/fingerprint.ts';
import { copilotHooksFile, hasCrewroom, HOOK_EVENTS, hookCommand, PLUGIN_ID, pluginEnabled, withAllowRule, withCrewroom, withoutAllowRule, withoutCrewroom } from './hooks-install.ts';
import { rmSync } from 'node:fs';
import { Store } from './core/store.ts';
import { claudeVersion, configPath, DEFAULT_LIMITS, findOnPath, MIN_CLAUDE, readLaunchKey, readRunsConfig, versionAtLeast, type ActionRow } from './runs.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    open: { type: 'boolean', default: true },
    'no-open': { type: 'boolean' },
    scope: { type: 'string' },
    tool: { type: 'string', default: 'claude' },
    yes: { type: 'boolean', short: 'y' },
    help: { type: 'boolean', short: 'h' },
    path: { type: 'string' },
    budget: { type: 'string' },
    turns: { type: 'string' },
    daily: { type: 'string' },
    'max-concurrent': { type: 'string' },
    days: { type: 'string' },
    project: { type: 'string' },
  },
});

const HOME = process.env.CREWROOM_HOME ?? join(homedir(), '.crewroom');
const PORT = Number(values.port ?? process.env.CREWROOM_PORT ?? 4870);
const BACKFILL_HOURS = Number(process.env.CREWROOM_BACKFILL_HOURS ?? 24);
// Claude Code is always watched; other tools only when their folder exists on this machine.
const adapters = [claudeCode, codex, copilot].filter((a) => a.present());

function usage(): never {
  console.log(`crewroom: see what your coding agents are doing

  crewroom [--port N] [--no-open]                 start the console (default port 4870)
  crewroom import                                 read all history into the local database
  crewroom hooks install [--scope user|project]   add crewroom's hooks to Claude Code settings
  crewroom hooks remove  [--scope user|project]   take them out again
  crewroom hooks install --tool codex             the same for Codex CLI (~/.codex/hooks.json); experimental
  crewroom hooks install --tool copilot           the same for Copilot CLI (~/.copilot/hooks/crewroom.json); experimental
  crewroom allow add '<rule>' [--scope local|project|user]
                                                  add a narrow permission rule crewroom suggested (default: local)
  crewroom allow remove '<rule>' [--scope ...]    take it out again
  crewroom agent model <role> <model> [--scope project|user]
                                                  set a sub-agent's model: line in .claude/agents/<role>.md
  crewroom runs on [--path <claude>]              let the page start Claude Code agents (off by default)
  crewroom runs off                               turn it off and stop running agents
  crewroom runs limits [--max-concurrent N] [--budget USD] [--turns N] [--daily USD]
  crewroom runs stop-all                          stop every agent crewroom started
  crewroom audit [--days 7]                       list what crewroom itself did
  crewroom setup [--project <path>]               plugins, skills, agents and MCP servers: cost per session and use
  crewroom open                                   open the console (with its launch key)

Data lives in ${HOME}. Nothing leaves this machine.`);
  process.exit(0);
}

function openBrowser(url: string) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function confirm(question: string): Promise<boolean> {
  if (values.yes) return true;
  if (!process.stdin.isTTY) {
    console.error('Not a terminal: re-run with --yes to confirm.');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function settingsPath(scope: string): string {
  if (scope === 'project') return resolve('.claude', 'settings.local.json'); // personal, never the shared settings.json
  if (scope === 'user') return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json');
  console.error(`Unknown scope "${scope}". Use user or project.`);
  process.exit(2);
}

const headerPath = () => (process.env.CREWROOM_HOME ? join(HOME, 'hook-header') : '$HOME/.crewroom/hook-header');

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    console.error(`${path} is not valid JSON. Nothing was changed.`);
    process.exit(1);
  }
}

function backupAndWrite(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const backup = `${path}.crewroom-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(path, backup);
    console.log(`Backup: ${backup}`);
  }
  writeFileSync(path, content);
}

/** Codex: same shape as Claude Code settings, in $CODEX_HOME/hooks.json. Codex asks you to trust new hooks in /hooks. */
async function codexHooks(action: 'install' | 'remove') {
  const path = join(codexHome(), 'hooks.json');
  const current = readJson(path);
  const command = hookCommand(PORT, headerPath(), '/api/hook/codex');
  const next = action === 'install' ? withCrewroom(current, command, CODEX_HOOK_EVENTS) : withoutCrewroom(current);
  if (JSON.stringify(next) === JSON.stringify(current)) return console.log(action === 'install' ? 'crewroom hooks for Codex are already installed.' : 'No crewroom hooks for Codex to remove.');
  console.log(`File: ${path}`);
  console.log(action === 'install' ? `Add one hook on: ${CODEX_HOOK_EVENTS.join(', ')}\nCommand:\n  ${command}\nCodex support is experimental. Your other hooks stay as they are.` : 'Remove the crewroom hooks. Your other hooks stay as they are.');
  if (!(await confirm('Write this change?'))) return console.log('Nothing was changed.');
  backupAndWrite(path, `${JSON.stringify(next, null, 2)}\n`);
  audit({ action: `hooks.${action}`, folder: path, tool: 'codex', result: 'written' });
  console.log(action === 'install' ? 'Installed. In Codex, open /hooks and trust the crewroom hook once; Codex skips new hooks until you do.' : 'Removed.');
}

/** Copilot: crewroom's own file in $COPILOT_HOME/hooks/, so no other hook file is touched. */
async function copilotHooks(action: 'install' | 'remove') {
  const path = join(copilotHome(), 'hooks', 'crewroom.json');
  if (action === 'remove') {
    if (!existsSync(path)) return console.log('No crewroom hooks for Copilot to remove.');
    console.log(`Delete: ${path}`);
    if (!(await confirm('Delete this file?'))) return console.log('Nothing was changed.');
    rmSync(path);
    audit({ action: 'hooks.remove', folder: path, tool: 'copilot', result: 'deleted' });
    return console.log('Removed.');
  }
  const content = `${JSON.stringify(copilotHooksFile(PORT, headerPath(), COPILOT_HOOK_EVENTS), null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return console.log('crewroom hooks for Copilot are already installed.');
  console.log(`File: ${path} (crewroom's own file; your other hook files are not touched)`);
  console.log(`One hook on: ${COPILOT_HOOK_EVENTS.join(', ')}. Copilot support is experimental. macOS and Linux only for now.`);
  if (!(await confirm('Write this file?'))) return console.log('Nothing was changed.');
  backupAndWrite(path, content);
  audit({ action: 'hooks.install', folder: path, tool: 'copilot', result: 'written' });
  console.log('Installed. Start a new Copilot session to load it.');
}

async function hooks(action: string | undefined) {
  if (action !== 'install' && action !== 'remove') usage();
  if (values.tool === 'codex') return codexHooks(action);
  if (values.tool === 'copilot') return copilotHooks(action);
  if (values.tool !== 'claude') {
    console.error(`Unknown tool "${values.tool}". Use claude, codex or copilot.`);
    process.exit(2);
  }
  const path = settingsPath(values.scope ?? 'user');
  let settings: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      console.error(`${path} is not valid JSON. Nothing was changed.`);
      process.exit(1);
    }
  }
  if (action === 'install') {
    const files = [settingsPath('user'), resolve('.claude', 'settings.json'), resolve('.claude', 'settings.local.json')];
    const viaPlugin = files.some((f) => {
      try {
        return pluginEnabled(JSON.parse(readFileSync(f, 'utf8')));
      } catch {
        return false;
      }
    });
    if (viaPlugin) {
      console.log(`The ${PLUGIN_ID} plugin is enabled and already sends these events. Nothing was changed.`);
      return;
    }
  }
  const headerFile = headerPath();
  const command = hookCommand(PORT, headerFile);
  const next = action === 'install' ? withCrewroom(settings, command) : withoutCrewroom(settings);
  if (JSON.stringify(next) === JSON.stringify(settings)) {
    console.log(action === 'install' ? 'crewroom hooks are already installed.' : 'No crewroom hooks to remove.');
    return;
  }

  console.log(`File: ${path}`);
  if (action === 'install') {
    console.log(`${hasCrewroom(settings) ? 'Replace' : 'Add'} one hook on: ${HOOK_EVENTS.join(', ')}`);
    console.log(`Command:\n  ${command}`);
    console.log('Your other hooks stay as they are. Normal tool calls are not hooked, so they pay nothing.');
  } else {
    console.log('Remove the crewroom hooks. Your other hooks stay as they are.');
  }
  if (!(await confirm('Write this change?'))) {
    console.log('Nothing was changed.');
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const backup = `${path}.crewroom-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(path, backup);
    console.log(`Backup: ${backup}`);
  }
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  audit({ action: `hooks.${action}`, folder: path, result: 'written' });
  console.log(action === 'install' ? 'Installed. Start crewroom to see permission prompts in the inbox.' : 'Removed.');
}

/** Adds or removes one narrow allow rule, as suggested in crewroom's inbox. Shows the change, asks, backs up. */
async function allow(action: string | undefined, rule: string | undefined) {
  if ((action !== 'add' && action !== 'remove') || !rule) usage();
  const scope = values.scope ?? 'local';
  const path = scope === 'local' ? resolve('.claude', 'settings.local.json') : scope === 'project' ? resolve('.claude', 'settings.json') : scope === 'user' ? settingsPath('user') : '';
  if (!path) {
    console.error(`Unknown scope "${scope}". Use local, project or user.`);
    process.exit(2);
  }
  // Only rules crewroom itself would suggest: one program and subcommand, nothing destructive.
  if (action === 'add' && !isNarrowRule(rule)) {
    console.error(`crewroom only adds narrow rules such as 'Bash(npm run test *)'. "${rule}" is not one, so nothing was changed.`);
    process.exit(2);
  }
  const settings = readJson(path) as Record<string, any>;
  const next = action === 'add' ? withAllowRule(settings, rule) : withoutAllowRule(settings, rule);
  if (JSON.stringify(next) === JSON.stringify(settings)) {
    console.log(action === 'add' ? `${rule} is already allowed in ${path}.` : `${rule} is not in ${path}.`);
    return;
  }
  console.log(`${action === 'add' ? 'Add to' : 'Remove from'} permissions.allow in ${path}:\n  ${action === 'add' ? '+' : '-'} "${rule}"`);
  if (!(await confirm('Write this change?'))) return console.log('Nothing was changed.');
  backupAndWrite(path, JSON.stringify(next, null, 2) + '\n');
  audit({ action: `allow.${action}`, folder: path, detail: rule, result: 'written' });
  console.log(action === 'add' ? 'Done. New Claude Code sessions use it.' : 'Removed.');
}

/** Changes only the model: line of one sub-agent file, as suggested on the Cost tab. Shows the change, asks, backs up. */
async function agentModel(sub: string | undefined, role: string | undefined, model: string | undefined) {
  if (sub !== 'model' || !role || !model) usage();
  if (!ROLE_FILE.test(role)) {
    console.error(`"${role}" is not a plain agent name, so there is no agent file to change.`);
    process.exit(2);
  }
  if (!MODEL_VALUE.test(model)) {
    console.error(`Model must be sonnet, opus, haiku, inherit or a full claude-… model id; got "${model}".`);
    process.exit(2);
  }
  const scope = values.scope ?? 'project';
  const dir = scope === 'project' ? resolve('.claude', 'agents') : scope === 'user' ? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'agents') : '';
  if (!dir) {
    console.error(`Unknown scope "${scope}". Use project or user.`);
    process.exit(2);
  }
  // Matched by the frontmatter name:, as Claude Code does, so a renamed file is found too.
  const path = findAgentFile(dir, role) ?? join(dir, `${role}.md`);
  if (!existsSync(path)) {
    console.error(`No agent named ${role} in ${dir}. Nothing was changed.`);
    process.exit(1);
  }
  const text = readFileSync(path, 'utf8');
  const next = withAgentModel(text, model);
  if (!next) {
    console.error(`${path} has no frontmatter (--- … ---). Nothing was changed.`);
    process.exit(1);
  }
  if (next.text === text) return console.log(`${role} already uses model: ${model}.`);
  console.log(`In ${path}:\n  ${next.before ? `- ${next.before}` : '  (no model: line yet)'}\n  + model: ${model}`);
  if (!(await confirm('Write this change?'))) return console.log('Nothing was changed.');
  backupAndWrite(path, next.text);
  audit({ action: 'agent.model', folder: path, detail: `${role} ${model}`, result: 'written' });
  console.log('Done. New sub-agents of this role use it.');
}

/** The Setup view as text. Read-only: it only reads files and runs Claude Code's and TokenEconomizer's status commands. */
async function setup() {
  const project = resolve(values.project ?? '.');
  const store = new Store(join(HOME, 'crewroom.db'));
  let r: SetupReport;
  try {
    r = await setupReport(project, {
      claude: readRunsConfig(HOME).claudePath ?? findOnPath('claude'),
      te: tePath(),
      used: (since) => toUsedRows(store.usedSince(since)),
      spend: (since) => store.spendSince(since),
    });
  } finally {
    store.close();
  }
  const used = (u: { sessions: number; last: string } | null) => (u ? `used in ${u.sessions} session${u.sessions === 1 ? '' : 's'}, last ${u.last.slice(0, 10)}` : 'not used in 30 days');
  const tok = (n: number | null | undefined) => (n == null ? 'unknown' : `~${n} tok`);
  console.log(`Setup for ${project}\n`);
  if (r.claudeNote) console.log(`${r.claudeNote}\n`);
  console.log(`About ${r.total.tokens} tokens are added to every session here before you type anything.${r.total.unknownPlugins.length ? ` Not known for: ${r.total.unknownPlugins.join(', ')}.` : ''}`);
  if (r.total.top.length) console.log(`Biggest: ${r.total.top.map((t) => `${t.name} (${t.kind}, ~${t.tokens})`).join(', ')}`);
  if (r.mcp.length) console.log('MCP servers add their tool lists too; that is not counted here (run /context in Claude Code).');
  console.log('\nPlugins');
  for (const p of r.plugins) console.log(`  ${p.on ? 'on ' : 'off'}  ${p.name}${p.version ? ` ${p.version}` : ''}  ${p.on ? tok(p.alwaysOn) : ''}  ${p.on ? used(p.used) : ''}`.trimEnd());
  if (r.skills.length) {
    console.log('\nYour skills');
    for (const s of r.skills) console.log(`  ${s.name} (${s.scope})  ~${s.tokens} tok, estimate  ${used(s.used)}`);
  }
  console.log('\nAgents');
  if (!r.agents.length) console.log('  No agent files for this project or in your user folder.');
  for (const a of r.agents) {
    const extra = [a.permissionMode && a.permissionMode !== 'default' ? `mode ${a.permissionMode}` : '', a.hooks || a.mcpServers ? 'runs commands' : '', a.memory ? 'memory' : ''].filter(Boolean).join(', ');
    console.log(`  ${a.name} (${a.scope})  ${a.model ?? 'inherit'}  tools: ${a.tools ? a.tools.join(', ') : 'all'}${extra ? `  [${extra}]` : ''}  ${used(a.used)}`);
    for (const c of a.checks) console.log(`    ! ${c}`);
  }
  for (const a of r.pluginAgentChecks) for (const c of a.checks) console.log(`  ${a.name}: ! ${c}`);
  if (r.builtinAgents.length) console.log(`  Built-in or plugin agents seen: ${r.builtinAgents.map((b) => b.name).join(', ')}`);
  if (r.mcp.length) {
    console.log('\nMCP servers');
    for (const m of r.mcp) console.log(`  ${m.name} (${m.scope === 'plugin' ? `plugin ${m.plugin}` : m.scope})  ${used(m.used)}`);
  }
  console.log('\nNot used in 30 days');
  if (!r.unused.length) console.log('  Nothing: everything installed was used.');
  for (const u of r.unused) {
    console.log(`  ${u.name} (${u.kind})  ${tok(u.tokens)} every session`);
    if (u.command) console.log(`    ${u.command}`);
    console.log(`    ${u.note}`);
  }
  for (const h of r.helpers) {
    console.log(`\n${h.label}${h.on ? '' : ' (off)'}`);
    if ('te' in h) {
      if (h.note) console.log(`  ${h.note}`);
      if (h.te) console.log(`  micro-skills ${h.te.microskills}, tool pruning ${h.te.toolprune}, loop guard ${h.te.loopguard}; ${h.te.sessionsSeen} sessions seen, ${h.te.facts} facts, ${h.te.proposal.length} tools proposed, ${h.te.applied.length} applied`);
      for (const w of h.te?.warnings ?? []) console.log(`  ! ${w}`);
      for (const p of h.pointers ?? []) console.log(`  - ${p}`);
    } else console.log(`  Run in Claude Code: ${h.command}`);
    if (h.compare) console.log(h.compare.enough ? `  Estimated cost per session: ${h.compare.before.medianUsd!.toFixed(2)} USD before, ${h.compare.after.medianUsd!.toFixed(2)} USD after (${h.compare.before.sessions} and ${h.compare.after.sessions} sessions). An estimate; other changes in your work move it too.` : `  Before and after: not enough sessions yet (${h.compare.before.sessions} before, ${h.compare.after.sessions} after; 5 each needed).`);
  }
  console.log(`\nCounted: ${r.counted}`);
}

/** One audit row from the CLI, in the same database as the console. Never fails the command. */
function audit(row: ActionRow) {
  try {
    const store = new Store(join(HOME, 'crewroom.db'));
    store.addAction(row);
    store.close();
  } catch {
    // the change itself succeeded; the log is best effort here
  }
}

function writeConfig(next: Record<string, unknown>) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  backupAndWrite(configPath(HOME), `${JSON.stringify(next, null, 2)}\n`);
  try {
    chmodSync(configPath(HOME), 0o600);
  } catch {
    // Windows
  }
}

/** POST to the running console with the launch key from its 0600 file. */
async function toConsole(path: string): Promise<Response | undefined> {
  const key = readLaunchKey(HOME, PORT);
  if (!key) return undefined;
  try {
    return await fetch(`http://127.0.0.1:${PORT}${path}`, { method: 'POST', headers: { 'x-crewroom-ui': '1', 'x-crewroom-key': key, 'content-type': 'application/json' }, body: '{}' });
  } catch {
    return undefined;
  }
}

function money(v: string | undefined, name: string, max: number): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    console.error(`--${name} must be a number above 0 and at most ${max}.`);
    process.exit(2);
  }
  return n;
}

async function runs(sub: string | undefined) {
  const current = readJson(configPath(HOME)) as Record<string, any>;
  const before = { ...DEFAULT_LIMITS, ...(current.runs ?? {}) };
  if (sub === 'stop-all') {
    const res = await toConsole('/api/runs/stop-all');
    if (!res) return console.log(`No crewroom console answered on port ${PORT}. Nothing is running from it.`);
    const body = (await res.json().catch(() => ({}))) as { stopped?: number };
    return console.log(res.ok ? `Stopping ${body.stopped ?? 0} agent(s).` : `The console refused: ${res.status}.`);
  }
  if (sub === 'off') {
    if (current.runs?.enabled !== true) console.log('Starting agents is already off.');
    else {
      console.log(`In ${configPath(HOME)}:\n  - "enabled": true\n  + "enabled": false`);
      if (!(await confirm('Turn off starting agents?'))) return console.log('Nothing was changed.');
      writeConfig({ ...current, runs: { ...current.runs, enabled: false } });
      audit({ action: 'runs.off', result: 'turned off' });
    }
    const res = await toConsole('/api/runs/stop-all');
    if (res?.ok) console.log(`Stopped ${((await res.json()) as { stopped: number }).stopped} running agent(s).`);
    return console.log('Off. The page no longer offers to start agents.');
  }
  if (sub === 'limits') {
    const next = {
      ...before,
      ...(values['max-concurrent'] !== undefined && { maxConcurrent: Math.floor(money(values['max-concurrent'], 'max-concurrent', 10)!) }),
      ...(values.budget !== undefined && { maxBudgetUsd: money(values.budget, 'budget', 1_000) }),
      ...(values.turns !== undefined && { maxTurns: Math.floor(money(values.turns, 'turns', 10_000)!) }),
      ...(values.daily !== undefined && { dailyUsd: money(values.daily, 'daily', 10_000) }),
    };
    const changes = (['maxConcurrent', 'maxBudgetUsd', 'maxTurns', 'dailyUsd'] as const).filter((k) => next[k] !== before[k]);
    if (!changes.length) return console.log(`Limits: ${before.maxConcurrent} at once, $${before.maxBudgetUsd} and ${before.maxTurns} turns per run, $${before.dailyUsd} a day. Change them with --max-concurrent, --budget, --turns or --daily.`);
    console.log(`In ${configPath(HOME)}:`);
    for (const k of changes) console.log(`  ${k}: ${before[k]} -> ${next[k]}`);
    if (!(await confirm('Write these limits?'))) return console.log('Nothing was changed.');
    writeConfig({ ...current, runs: { ...(current.runs ?? {}), ...Object.fromEntries(changes.map((k) => [k, next[k]])) } });
    audit({ action: 'runs.limits', result: changes.map((k) => `${k} ${next[k]}`).join(', ') });
    return console.log('Saved. New runs use them.');
  }
  if (sub !== 'on') usage();
  const path = values.path ? resolve(values.path) : current.runs?.claudePath ?? findOnPath('claude');
  if (!path) {
    console.error('Claude Code (claude) is not on your PATH. Give its path: npx crewroom runs on --path /path/to/claude');
    process.exit(1);
  }
  const version = claudeVersion(path);
  if (!version) {
    console.error(`Could not run "${path} --version". Nothing was changed.`);
    process.exit(1);
  }
  if (!versionAtLeast(version, MIN_CLAUDE)) {
    console.error(`Claude Code ${version} is too old; starting agents needs ${MIN_CLAUDE} or newer. Nothing was changed.`);
    process.exit(1);
  }
  const runsNext = { ...(current.runs ?? {}), enabled: true, ...(values.path || !findOnPath('claude') ? { claudePath: path } : {}) };
  console.log(`File: ${configPath(HOME)}`);
  console.log(`  + "runs": ${JSON.stringify(runsNext)}`);
  console.log(`Claude Code ${version} at ${path}.`);
  console.log(`The page will be able to start Claude Code agents in folders you have already used it in, with your own settings and login.`);
  console.log(`It never uses bypass or auto mode and never adds allow rules. Limits: ${before.maxConcurrent} at once, $${before.maxBudgetUsd} and ${before.maxTurns} turns per run, $${before.dailyUsd} a day (estimates at API prices).`);
  if (!(await confirm('Turn on starting agents?'))) return console.log('Nothing was changed.');
  writeConfig({ ...current, runs: runsNext });
  audit({ action: 'runs.on', result: `Claude Code ${version}` });
  console.log('On. Reload the crewroom page; a Start agent button appears on the Board. Turn it off with: npx crewroom runs off');
}

async function auditList() {
  const days = Math.min(365, Math.max(1, Number(values.days ?? 7) || 7));
  const store = new Store(join(HOME, 'crewroom.db'));
  const rows = store.actions(new Date(Date.now() - days * 86_400_000).toISOString());
  store.close();
  if (!rows.length) return console.log(`crewroom took no actions in the last ${days} day(s).`);
  for (const r of rows) {
    const where = r.folder ? `  ${r.folder}` : '';
    const what = [r.tool, r.detail].filter(Boolean).join(' ');
    console.log(`${r.ts?.replace('T', ' ').slice(0, 19)}  ${r.action.padEnd(18)} ${r.result ?? ''}${what ? `  [${what}]` : ''}${r.costUsd !== undefined ? `  ~$${r.costUsd.toFixed(2)}` : ''}${where}`);
  }
}

function openConsole() {
  const key = readLaunchKey(HOME, PORT);
  if (!key) console.error(`No crewroom console with a launch key on port ${PORT}. Start it with npx crewroom${PORT === 4870 ? '' : ` --port ${PORT}`}.`);
  const url = `http://127.0.0.1:${PORT}/${key ? `#key=${key}` : ''}`;
  console.log(url);
  openBrowser(url);
}

async function importAll() {
  // Same database as the running console; WAL mode lets both write. Port 0: no clash with a running console.
  const app = await startApp({ port: 0, home: HOME, backfillHours: 0, adapters });
  const res = await fetch(`${app.url}/api/import`, { method: 'POST', headers: { 'x-crewroom-ui': '1' } });
  if (!res.ok) throw new Error(`import failed to start: ${res.status}`);
  let last = '';
  for (;;) {
    const s = (await (await fetch(`${app.url}/api/import`)).json()) as { running: boolean; done: number; total: number; error: string | null };
    const line = `${s.done}/${s.total} files`;
    if (line !== last) process.stdout.write(`\r${line}`);
    last = line;
    if (!s.running) {
      process.stdout.write('\n');
      if (s.error) throw new Error(s.error);
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await app.close();
  console.log('History imported.');
}

async function serve() {
  const app = await startApp({ port: PORT, home: HOME, backfillHours: BACKFILL_HOURS, adapters, log: (m) => console.log(`crewroom: ${m}`) });
  console.log(`crewroom: ${app.url}  (reading the last ${BACKFILL_HOURS}h of sessions…)`);
  if (values.open && !values['no-open']) openBrowser(app.openUrl);
  if (readRunsConfig(HOME).enabled) console.log('crewroom: starting agents is on. To open the page again with its key: npx crewroom open');
  const started = Date.now();
  void app.ready.then(() => console.log(`crewroom: ready, ${app.sessions()} sessions from the last ${BACKFILL_HOURS}h (${((Date.now() - started) / 1000).toFixed(1)}s)`));
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  if (values.help) usage();
  const [cmd, sub] = positionals;
  if (!cmd) await serve();
  else if (cmd === 'import') await importAll();
  else if (cmd === 'hooks') await hooks(sub);
  else if (cmd === 'allow') await allow(sub, positionals[2]);
  else if (cmd === 'agent') await agentModel(sub, positionals[2], positionals[3]);
  else if (cmd === 'runs') await runs(sub);
  else if (cmd === 'audit') await auditList();
  else if (cmd === 'setup') await setup();
  else if (cmd === 'open') openConsole();
  else usage();
} catch (err) {
  const msg = String((err as Error)?.message ?? err);
  console.error(/EADDRINUSE/.test(msg) ? `Port ${PORT} is busy. Is crewroom already running? Try --port.` : `crewroom: ${msg}`);
  process.exit(1);
}
