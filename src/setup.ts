// Phase 6: the Setup view. What is installed, what it costs every session, what is used, and how helpers are doing.
// Read-only: the only commands run are `claude plugin list --json`, `claude plugin details <name>` and
// `te status --json` (owner decisions D1, D4). Agent and skill files are read for their frontmatter only (D2);
// MCP servers are kept by name only (D3).
import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { estimateUsd } from './core/prices.ts';
import { clip, redact } from './core/redact.ts';
import { command } from './runs.ts';

const DAY = 86_400_000;
export const USAGE_DAYS = 30;
export const COMPARE_DAYS = 14;
export const COMPARE_MIN_SESSIONS = 5;

// ---------- frontmatter ----------

export type FrontValue = string | string[] | true; // true: a nested block crewroom does not read (hooks, mcpServers…)
export interface Front {
  fields: Record<string, FrontValue>;
  keys: string[];
}

const unquote = (v: string) => {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

/** The YAML subset agent and skill files use: `key: value`, flow and block lists, block scalars. Nested maps are skipped. */
export function readFrontmatter(text: string): Front | undefined {
  const m = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return undefined;
  const fields: Record<string, FrontValue> = {};
  const keys: string[] = [];
  let current: string | undefined;
  let mode: 'pending' | 'list' | 'map' | 'text' | 'done' = 'done';
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const top = !/^\s/.test(raw) ? raw.match(/^([A-Za-z_][\w-]*)\s*:(?:\s+(.*)|\s*)$/) : null;
    if (top) {
      const [, key, rest = ''] = top;
      current = key;
      keys.push(key);
      const v = rest.trim();
      if (!v) {
        fields[key] = true;
        mode = 'pending';
      } else if (/^[|>][+-]?$/.test(v)) {
        fields[key] = '';
        mode = 'text';
      } else if (v.startsWith('[')) {
        fields[key] = v.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
        mode = 'done';
      } else {
        fields[key] = unquote(v);
        mode = 'text'; // a plain value may go on over indented lines
      }
      continue;
    }
    if (!current) return undefined;
    const item = raw.match(/^\s*-\s+(.*)$/);
    if ((mode === 'pending' || mode === 'list') && item) {
      fields[current] = [...(Array.isArray(fields[current]) ? (fields[current] as string[]) : []), unquote(item[1])];
      mode = 'list';
    } else if (mode === 'pending' || mode === 'map') {
      if (!/^\s/.test(raw)) return undefined;
      fields[current] = true;
      mode = 'map';
    } else if (mode === 'text' && /^\s/.test(raw)) {
      const prev = fields[current];
      fields[current] = `${typeof prev === 'string' ? prev : ''} ${raw.trim()}`.trim();
    } else if (mode === 'list' || mode === 'done') {
      if (!/^\s/.test(raw)) return undefined;
    } else {
      return undefined;
    }
  }
  return { fields, keys };
}

/** The first 64 KB is plenty for any frontmatter; the body after it is never needed. */
function head(path: string): string | undefined {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(65_536);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const str = (v: FrontValue | undefined) => (typeof v === 'string' && v ? v : undefined);
const list = (v: FrontValue | undefined) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
const tokensOf = (...parts: (string | undefined)[]) => Math.ceil(parts.filter(Boolean).join(' ').length / 4);

// ---------- agents and skills ----------

export const AGENT_FIELDS = ['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'skills', 'mcpServers', 'hooks', 'memory', 'background', 'effort', 'isolation', 'color', 'initialPrompt'];
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions', 'manual'];
export const SKIPS_PROMPTS = ['acceptEdits', 'auto', 'bypassPermissions'];
const squash = (k: string) => k.toLowerCase().replace(/[-_]/g, '');

export interface AgentInfo {
  name: string;
  file: string;
  scope: 'project' | 'user' | 'plugin';
  plugin?: string;
  description?: string;
  model?: string;
  /** null: no tools line, so every tool. */
  tools: string[] | null;
  permissionMode?: string;
  hooks: boolean;
  mcpServers: boolean;
  memory: boolean;
  unknown: string[];
  tokens: number;
  readable: boolean;
  checks: string[];
}

export function readAgents(dir: string, scope: AgentInfo['scope'], plugin?: string): AgentInfo[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const file = join(dir, f);
    const front = readFrontmatter(head(file) ?? '');
    const base = { file, scope, plugin, tools: null, hooks: false, mcpServers: false, memory: false, unknown: [], tokens: 0, checks: [] as string[] };
    if (!front) return { ...base, name: f.replace(/\.md$/, ''), readable: false, checks: ["Can't read this file's frontmatter (--- … ---)."] };
    const x = front.fields;
    const name = str(x.name);
    const description = str(x.description);
    const mode = str(x.permissionMode);
    const info: AgentInfo = {
      ...base,
      name: name ?? f.replace(/\.md$/, ''),
      description: description ? clip(redact(description), 300) : undefined,
      model: str(x.model),
      tools: list(x.tools) ?? null,
      permissionMode: mode ? (MODES.includes(mode) ? mode : 'other') : undefined,
      hooks: x.hooks !== undefined,
      mcpServers: x.mcpServers !== undefined,
      memory: x.memory !== undefined,
      unknown: front.keys.filter((k) => !AGENT_FIELDS.includes(k)),
      tokens: tokensOf(name, description),
      readable: true,
    };
    if (!name) info.checks.push('No name: line. Claude Code needs one.');
    if (!description) info.checks.push('No description: line. Claude Code needs one to know when to use this agent.');
    for (const k of info.unknown) {
      const likely = AGENT_FIELDS.find((a) => squash(a) === squash(k));
      info.checks.push(`Claude Code ignores the field "${k}"${likely ? `. Did you mean "${likely}"?` : '.'}`);
    }
    if (scope === 'plugin') {
      const ignored = [mode && 'permissionMode', info.hooks && 'hooks', info.mcpServers && 'mcpServers'].filter(Boolean);
      if (ignored.length) info.checks.push(`Claude Code ignores ${ignored.join(', ')} in plugin agents.`);
    }
    return info;
  });
}

/** Checks that need more than one file: two files with one name, and user agents hidden by project agents. */
export function crossChecks(agents: AgentInfo[]) {
  const byFolder = new Map<string, AgentInfo[]>();
  for (const a of agents) {
    if (!a.readable) continue;
    const k = `${a.scope}|${a.plugin ?? ''}|${a.name}`;
    byFolder.set(k, [...(byFolder.get(k) ?? []), a]);
  }
  for (const same of byFolder.values()) {
    if (same.length < 2) continue;
    for (const a of same) a.checks.push(`${same.length} files here use the name "${a.name}" (${same.map((s) => basename(s.file)).join(', ')}). Claude Code loads only one.`);
  }
  const projectNames = new Set(agents.filter((a) => a.scope === 'project' && a.readable).map((a) => a.name));
  for (const a of agents) if (a.scope === 'user' && projectNames.has(a.name)) a.checks.push("Hidden by the project's agent with the same name.");
}

/** The agent file Claude Code would use for this name: matched by the frontmatter name:, as Claude Code does. */
export function findAgentFile(dir: string, name: string): string | undefined {
  const direct = join(dir, `${name}.md`);
  if (existsSync(direct)) {
    const own = str(readFrontmatter(head(direct) ?? '')?.fields.name);
    if (!own || own === name) return direct;
  }
  return readAgents(dir, 'project').find((a) => a.readable && a.name === name)?.file;
}

export interface SkillInfo {
  name: string;
  scope: 'project' | 'user';
  file: string;
  description?: string;
  tokens: number;
}

export function readSkills(dir: string, scope: SkillInfo['scope']): SkillInfo[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.flatMap((d) => {
    const file = join(dir, d, 'SKILL.md');
    if (!existsSync(file)) return [];
    const x = readFrontmatter(head(file) ?? '')?.fields ?? {};
    const name = str(x.name) ?? d;
    const description = str(x.description);
    return [{ name, scope, file, description: description ? clip(redact(description), 300) : undefined, tokens: tokensOf(name, description) }];
  });
}

// ---------- plugins ----------

export interface PluginEntry {
  id: string;
  name: string;
  version?: string;
  scope?: string;
  on: boolean;
  installedAt?: string;
  installPath?: string;
  mcp: string[];
}

/** `claude plugin list --json`, cut to the fields crewroom uses. MCP server settings are dropped here: names only (D3). */
export function parsePluginList(json: string): PluginEntry[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  const arr = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.plugins) ? (raw as any).plugins : undefined;
  if (!arr) return undefined;
  return arr.filter((p: any) => p && typeof p.id === 'string').map((p: any) => ({
    id: clip(p.id, 120),
    name: clip(p.id.split('@')[0], 80),
    version: typeof p.version === 'string' ? clip(p.version, 40) : undefined,
    scope: typeof p.scope === 'string' ? clip(p.scope, 20) : undefined,
    on: p.enabled === true || p.projectEnabled === true,
    installedAt: typeof p.installedAt === 'string' && !Number.isNaN(Date.parse(p.installedAt)) ? new Date(p.installedAt).toISOString() : undefined,
    installPath: typeof p.installPath === 'string' ? p.installPath : undefined,
    mcp: p.mcpServers && typeof p.mcpServers === 'object' ? Object.keys(p.mcpServers).map((k) => clip(k, 60)) : [],
  }));
}

export interface PluginDetails {
  alwaysOn?: number;
  skills: string[];
  agents: string[];
  mcp: string[];
  hooks: number;
}

const tok = (n: string, k: string) => Math.round(Number(n.replace(/,/g, '')) * (k ? 1000 : 1));

/** `claude plugin details <name>` is text only: anything unexpected gives undefined, shown as "unknown". */
export function parsePluginDetails(text: string): PluginDetails | undefined {
  if (!/Component inventory/.test(text)) return undefined;
  const names = (label: string) => {
    const m = text.match(new RegExp(`^\\s*${label} \\((\\d+)\\)(?:[ \\t]+(.*))?$`, 'm'));
    if (!m) return undefined;
    const rest = (m[2] ?? '').replace(/\s+\(.*\)\s*$/, '').trim();
    return { count: Number(m[1]), names: rest ? rest.split(/,\s*/).map((s) => clip(s.trim(), 80)).filter(Boolean) : [] };
  };
  const skills = names('Skills');
  const agents = names('Agents');
  const mcp = names('MCP servers');
  const hooks = names('Hooks');
  if (!skills || !agents || !mcp || !hooks) return undefined;
  const always = text.match(/Always-on:\s*~?([\d.,]+)(k?)\s*tok/i);
  return { alwaysOn: always ? tok(always[1], always[2]) : undefined, skills: skills.names, agents: agents.names, mcp: mcp.names, hooks: hooks.count };
}

// ---------- MCP servers outside plugins ----------

export interface McpEntry {
  name: string;
  scope: 'user' | 'local' | 'project' | 'plugin';
  plugin?: string;
}

/** Names only: commands, arguments, URLs, headers and env are never kept (D3). */
export function mcpServers(project: string, configDir: string, claudeJson: string): McpEntry[] {
  const keysOf = (file: string, pick: (j: any) => unknown) => {
    try {
      const v = pick(JSON.parse(readFileSync(file, 'utf8')));
      return v && typeof v === 'object' ? Object.keys(v).map((k) => clip(k, 60)) : [];
    } catch {
      return [];
    }
  };
  return [
    ...keysOf(claudeJson, (j) => j?.mcpServers).map((name) => ({ name, scope: 'user' as const })),
    ...keysOf(claudeJson, (j) => j?.projects?.[project]?.mcpServers).map((name) => ({ name, scope: 'local' as const })),
    ...keysOf(join(project, '.mcp.json'), (j) => j?.mcpServers).map((name) => ({ name, scope: 'project' as const })),
  ];
}

// ---------- TokenEconomizer ----------

export interface TeSummary {
  on: boolean;
  microskills?: string;
  toolprune?: string;
  loopguard?: string;
  facts: number;
  sessionsSeen: number;
  proposal: string[];
  applied: string[];
  nudges: number;
  overheadPct?: number;
  warnings: string[];
  repoRoot?: string;
  elsewhere: boolean;
}

const short = (v: unknown, n = 40) => (typeof v === 'string' ? clip(redact(v), n) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const strings = (v: unknown, max: number, n = 80) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => clip(redact(x), n)) : []);
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** `te status --json`, cut to the fields the panel shows (D4). */
export function teSummary(json: string, project: string): TeSummary | undefined {
  let d: any;
  try {
    d = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!d || typeof d !== 'object') return undefined;
  const c = d.config ?? {};
  const root = typeof d.repo_root === 'string' ? d.repo_root : undefined;
  return {
    on: c.enabled !== false,
    microskills: short(c.microskills),
    toolprune: short(c.toolprune),
    loopguard: short(c.loopguard),
    facts: num(d.microskills?.injected_lines),
    sessionsSeen: Math.max(num(d.toolprune?.sessions), num(d.ledger?.sessions)),
    proposal: strings(d.toolprune?.proposal, 30),
    applied: strings(d.toolprune?.applied, 30),
    nudges: num(d.ledger?.nudges),
    overheadPct: typeof d.ledger?.overhead_frac === 'number' ? Math.round(d.ledger.overhead_frac * 1000) / 10 : undefined,
    warnings: strings(d.warnings, 5, 200),
    repoRoot: root ? clip(root, 300) : undefined,
    elsewhere: !!root && real(root) !== real(project),
  };
}

export function tePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const p = join(env.TOKENECONOMIZER_HOME ?? join(homedir(), '.tokeneconomizer'), 'bin', process.platform === 'win32' ? 'te.cmd' : 'te');
  return existsSync(p) ? p : undefined;
}

// ---------- usage and spend ----------

/** One row per session and thing used: skills, typed slash commands, MCP servers, sub-agent roles. */
export interface UsedRow {
  session: string;
  project?: string | null;
  kind: 'skill' | 'command' | 'mcp' | 'agent';
  name: string;
  last: string;
}

export interface Used {
  sessions: number;
  last: string;
}

/** `mcp__<server>__<tool>` → server. Plugin servers are named `plugin_<plugin>_<server>`. */
export const mcpServerOf = (tool: string) => {
  if (!tool.startsWith('mcp__')) return undefined;
  const parts = tool.slice(5).split('__');
  return parts.length >= 2 && parts[0] ? parts.slice(0, -1).join('__') : undefined;
};

/** Rows from the store (Store.usedSince) as what was used, per session. */
export function toUsedRows(raw: { session: string; project?: string | null; kind: string; tool?: string | null; summary?: string | null; agent?: string | null; text?: string | null; last: string }[]): UsedRow[] {
  return raw.flatMap((r): UsedRow[] => {
    const base = { session: r.session, project: r.project, last: r.last };
    if (r.kind === 'agent' && r.agent) return [{ ...base, kind: 'agent', name: r.agent }];
    if (r.kind === 'prompt' && r.text) {
      const m = r.text.match(/^\/([\w:.-]{1,80})(?:\s|$)/);
      return m ? [{ ...base, kind: 'command', name: m[1] }] : [];
    }
    if (r.tool === 'Skill' && r.summary) return [{ ...base, kind: 'skill', name: r.summary.replace(/^\//, '') }];
    const server = r.tool ? mcpServerOf(r.tool) : undefined;
    return server ? [{ ...base, kind: 'mcp', name: server }] : [];
  });
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_');

export class Usage {
  private rows: UsedRow[];
  constructor(rows: UsedRow[]) {
    this.rows = rows;
  }
  private of(test: (r: UsedRow) => boolean): Used | null {
    const hit = this.rows.filter(test);
    if (!hit.length) return null;
    return { sessions: new Set(hit.map((r) => r.session)).size, last: hit.reduce((m, r) => (r.last > m ? r.last : m), '') };
  }
  skill(name: string, plugin?: string) {
    const names = plugin ? [`${plugin}:${name}`, name] : [name];
    return this.of((r) => (r.kind === 'skill' || r.kind === 'command') && names.includes(r.name));
  }
  agent(name: string, plugin?: string) {
    const names = plugin ? [`${plugin}:${name}`, name] : [name];
    return this.of((r) => r.kind === 'agent' && names.includes(r.name));
  }
  mcp(server: string, plugin?: string) {
    const keys = plugin ? [`plugin_${norm(plugin)}_${norm(server)}`] : [norm(server)];
    return this.of((r) => r.kind === 'mcp' && keys.includes(norm(r.name)));
  }
  /** Anything of a plugin: its skills, commands, agents or MCP servers. */
  plugin(p: string, d: PluginDetails | undefined, mcp: string[]) {
    const pre = `${p}:`;
    const prefix = `plugin_${norm(p)}_`;
    const skills = new Set(d?.skills ?? []);
    return this.of((r) => {
      if (r.kind === 'mcp') return norm(r.name).startsWith(prefix) || mcp.some((s) => norm(r.name) === `${prefix}${norm(s)}`);
      if (r.name.startsWith(pre)) return true;
      return (r.kind === 'skill' || r.kind === 'command') && skills.has(r.name);
    });
  }
  roles() {
    return [...new Set(this.rows.filter((r) => r.kind === 'agent').map((r) => r.name))];
  }
}

export interface SpendRow {
  session: string;
  project?: string | null;
  model?: string | null;
  first: string;
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

/** Estimated cost per session at API prices, with when it started. */
export function sessionCosts(rows: SpendRow[], projectOf: (s: string) => string | undefined = () => undefined) {
  const out = new Map<string, { session: string; project?: string; first: string; usd: number }>();
  for (const r of rows) {
    const usd = estimateUsd(r.model ?? undefined, { in: r.in, out: r.out, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, cacheWrite1h: r.cacheWrite1h }) ?? 0;
    const s = out.get(r.session) ?? { session: r.session, project: projectOf(r.session) ?? r.project ?? undefined, first: r.first, usd: 0 };
    s.usd += usd;
    if (r.first < s.first) s.first = r.first;
    s.project ??= r.project ?? undefined;
    out.set(r.session, s);
  }
  return [...out.values()];
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export interface Compare {
  before: { sessions: number; medianUsd?: number };
  after: { sessions: number; medianUsd?: number };
  enough: boolean;
}

/** Median estimated cost per session in the 14 days before and after a date; only shown with 5 sessions on each side (D5). */
export function beforeAfter(sessions: { first: string; usd: number }[], at: string, now = Date.now()): Compare {
  const t = Date.parse(at);
  const before = sessions.filter((s) => Date.parse(s.first) >= t - COMPARE_DAYS * DAY && Date.parse(s.first) < t).map((s) => s.usd);
  const after = sessions.filter((s) => Date.parse(s.first) >= t && Date.parse(s.first) < Math.min(now, t + COMPARE_DAYS * DAY)).map((s) => s.usd);
  const enough = before.length >= COMPARE_MIN_SESSIONS && after.length >= COMPARE_MIN_SESSIONS;
  return {
    before: { sessions: before.length, medianUsd: enough ? median(before) : undefined },
    after: { sessions: after.length, medianUsd: enough ? median(after) : undefined },
    enough,
  };
}

// ---------- the report ----------

export type RunTool = (path: string, args: string[], cwd?: string) => Promise<string | undefined>;

/** No shell, 10 s, output capped. Undefined on any failure. */
export const runTool: RunTool = (path, args, cwd) =>
  new Promise((resolve) => {
    const [cmd, argv] = command(path, args);
    execFile(cmd, argv, { cwd, timeout: 10_000, maxBuffer: 4 << 20, windowsHide: true, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }, (err, stdout) => resolve(err ? undefined : stdout));
  });

export interface SetupDeps {
  claude?: string;
  te?: string;
  run?: RunTool;
  configDir?: string;
  claudeJson?: string;
  used: (sinceTs: string) => UsedRow[];
  spend: (sinceTs: string) => SpendRow[];
  projectOf?: (session: string) => string | undefined;
  now?: number;
}

// Plugin details do not change within a version: read once per id and version.
const detailsCache = new Map<string, PluginDetails | null>();

async function inBatches<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(f))));
  return out;
}

const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const HELPERS = ['tokeneconomizer', 'claude-code-setup', 'claude-md-management'];

export async function setupReport(project: string, d: SetupDeps) {
  const now = d.now ?? Date.now();
  const run = d.run ?? runTool;
  const configDir = d.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const claudeJson = d.claudeJson ?? (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json'));
  const inProject = (p?: string | null) => !!p && (p === project || real(p) === real(project));

  // Plugins
  let claudeNote: string | undefined;
  let plugins: PluginEntry[] = [];
  if (!d.claude) claudeNote = "Claude Code's command (claude) is not on your PATH, so plugins can't be listed. `npx crewroom runs on --path <claude>` tells crewroom where it is (it also turns on starting agents).";
  else {
    const out = await run(d.claude, ['plugin', 'list', '--json'], project);
    const parsed = out === undefined ? undefined : parsePluginList(out);
    if (!parsed) claudeNote = "Couldn't read the plugin list from `claude plugin list --json`.";
    else plugins = parsed;
  }
  const details = new Map<string, PluginDetails | undefined>();
  await inBatches(plugins.filter((p) => p.on), 4, async (p) => {
    const key = `${p.id}@${p.version ?? ''}`;
    if (!detailsCache.has(key)) {
      const out = await run(d.claude!, ['plugin', 'details', p.name], project);
      detailsCache.set(key, (out ? parsePluginDetails(out) : undefined) ?? null);
    }
    details.set(p.id, detailsCache.get(key) ?? undefined);
  });

  // Usage over 30 days, in this project
  const since = new Date(now - USAGE_DAYS * DAY).toISOString();
  const projectOf = (r: { session: string; project?: string | null }) => d.projectOf?.(r.session) ?? r.project;
  const usage = new Usage(d.used(since).filter((r) => inProject(projectOf(r))));

  // Agents and skills
  const agents = [
    ...readAgents(join(project, '.claude', 'agents'), 'project'),
    ...readAgents(join(configDir, 'agents'), 'user'),
    ...plugins.filter((p) => p.on && p.installPath).flatMap((p) => readAgents(join(p.installPath!, 'agents'), 'plugin', p.name)),
  ];
  crossChecks(agents);
  const fileRoles = new Set(agents.flatMap((a) => (a.plugin ? [a.name, `${a.plugin}:${a.name}`] : [a.name])));
  const builtin = usage.roles().filter((r) => !fileRoles.has(r));
  const skills = [...readSkills(join(project, '.claude', 'skills'), 'project'), ...readSkills(join(configDir, 'skills'), 'user')];
  const mcp = mcpServers(project, configDir, claudeJson);

  const pluginRows = plugins.map((p) => {
    const det = details.get(p.id);
    return {
      id: p.id, name: p.name, version: p.version, scope: p.scope, on: p.on, installedAt: p.installedAt,
      alwaysOn: p.on ? det?.alwaysOn ?? null : 0,
      detailsKnown: !!det,
      skills: det?.skills ?? [], agents: det?.agents ?? [], mcp: det?.mcp ?? p.mcp, hooks: det?.hooks ?? 0,
      used: p.on ? usage.plugin(p.name, det, det?.mcp ?? p.mcp) : null,
    };
  });
  const agentRows = agents.filter((a) => a.scope !== 'plugin').map((a) => ({ ...a, used: usage.agent(a.name) }));
  const pluginAgentChecks = agents.filter((a) => a.scope === 'plugin' && a.checks.length).map((a) => ({ name: `${a.plugin}:${a.name}`, checks: a.checks }));
  const skillRows = skills.map((s) => ({ ...s, used: usage.skill(s.name) }));
  const mcpRows = [
    ...mcp.map((m) => ({ ...m, used: usage.mcp(m.name) })),
    ...pluginRows.filter((p) => p.on).flatMap((p) => p.mcp.map((name) => ({ name, scope: 'plugin' as const, plugin: p.name, used: usage.mcp(name, p.name) }))),
  ];

  // Every-session cost
  const costed = [
    ...pluginRows.filter((p) => p.on).map((p) => ({ kind: 'plugin', name: p.name, tokens: p.alwaysOn, estimate: false })),
    ...skillRows.map((s) => ({ kind: 'skill', name: s.name, tokens: s.tokens, estimate: true })),
    ...agentRows.filter((a) => a.readable && !a.checks.some((c) => c.startsWith('Hidden'))).map((a) => ({ kind: 'agent', name: a.name, tokens: a.tokens, estimate: true })),
  ];
  const known = costed.filter((c) => typeof c.tokens === 'number') as { kind: string; name: string; tokens: number; estimate: boolean }[];
  const total = {
    tokens: known.reduce((n, c) => n + c.tokens, 0),
    unknownPlugins: pluginRows.filter((p) => p.on && p.alwaysOn === null).map((p) => p.name),
    mcpNotCounted: mcpRows.length,
    top: [...known].sort((a, b) => b.tokens - a.tokens).filter((c) => c.tokens > 0).slice(0, 5),
  };

  // Not used in 30 days, most expensive first. Plugins with hooks work without being called, so they are left out.
  const cd = `cd ${shq(project)} && `;
  const unused = [
    ...pluginRows.filter((p) => p.on && !p.used && p.hooks === 0 && p.detailsKnown && (p.alwaysOn ?? 0) > 0 && !HELPERS.includes(p.name)).map((p) => ({
      kind: 'plugin', name: p.name, tokens: p.alwaysOn as number | null, command: `claude plugin disable ${shq(p.id)}`,
      note: `Turns it off for every project. Undo: claude plugin enable ${p.id}`,
    })),
    ...skillRows.filter((s) => !s.used).map((s) => ({ kind: 'skill', name: s.name, tokens: s.tokens as number | null, command: undefined as string | undefined, note: `Your ${s.scope} skill: ${s.file}` })),
    ...agentRows.filter((a) => a.readable && !a.used).map((a) => ({ kind: 'agent', name: a.name, tokens: a.tokens as number | null, command: undefined as string | undefined, note: `Your ${a.scope} agent: ${a.file}` })),
    ...mcpRows.filter((m) => m.scope !== 'plugin' && !m.used).map((m) => ({
      kind: 'mcp', name: m.name, tokens: null, command: `${m.scope === 'user' ? '' : cd}claude mcp remove ${shq(m.name)} -s ${m.scope}`,
      note: `Removes its settings${m.scope === 'project' ? ' from .mcp.json, which others may share' : ''}; you would have to add it again. Its token cost is not known: run /context in Claude Code to see it.`,
    })),
  ].sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));

  // Helpers (D4): only the ones installed, only what they report.
  const costs = sessionCosts(d.spend(new Date(now - 90 * DAY).toISOString()), d.projectOf).filter((s) => inProject(s.project));
  const helpers = [];
  for (const p of pluginRows.filter((x) => HELPERS.includes(x.name))) {
    const compare = p.installedAt ? beforeAfter(costs, p.installedAt, now) : undefined;
    if (p.name === 'tokeneconomizer') {
      let te: TeSummary | undefined;
      let note: string | undefined;
      if (!p.on) note = 'Installed but turned off.';
      else if (!d.te) note = "Its te command was not found in ~/.tokeneconomizer/bin, so its status can't be shown.";
      else {
        const out = await run(d.te, ['--cwd', project, 'status', '--json'], project);
        te = out === undefined ? undefined : teSummary(out, project);
        if (!te) note = "Couldn't read `te status --json`.";
      }
      const pointers: string[] = [];
      if (te && te.sessionsSeen === 0) pointers.push('It has seen no sessions in this project yet. Sessions you start in a parent folder count for that folder instead.');
      if (te?.elsewhere && te.repoRoot) pointers.push(`It counts this project as part of ${te.repoRoot}.`);
      if (te && te.toolprune === 'propose' && te.proposal.length) pointers.push(`Tool pruning is only proposing here (${te.proposal.length} tools). To review it: /tokeneconomizer:toolprune`);
      if (te && te.microskills === 'off') pointers.push('Micro-skills are off. To see what they would do: /tokeneconomizer:microskills');
      helpers.push({ id: p.name, label: 'TokenEconomizer', on: p.on, installedAt: p.installedAt, te, note, pointers, compare });
    } else {
      const skill = p.name === 'claude-code-setup' ? 'claude-automation-recommender' : 'claude-md-improver';
      helpers.push({ id: p.name, label: p.name === 'claude-code-setup' ? 'Claude Code setup (Anthropic)' : 'CLAUDE.md management (Anthropic)', on: p.on, installedAt: p.installedAt, command: `/${p.name}:${skill}`, compare });
    }
  }
  const evidence = [
    `crewroom Setup evidence for ${project} (last ${USAGE_DAYS} days):`,
    `- About ${total.tokens} tokens are added to every session before the first prompt.`,
    unused.length ? `- Not used: ${unused.slice(0, 12).map((u) => `${u.name} (${u.kind})`).join(', ')}.` : '- Everything installed was used.',
    agentRows.some((a) => a.checks.length) ? `- Agent file problems: ${agentRows.filter((a) => a.checks.length).map((a) => `${a.name}: ${a.checks[0]}`).join(' ')}` : '',
  ].filter(Boolean).join('\n');

  return {
    project,
    generatedAt: new Date(now).toISOString(),
    claudeNote,
    counted: 'Skill calls by Claude, slash commands you typed, MCP tool calls and sub-agent runs, from the transcripts crewroom reads.',
    total,
    plugins: pluginRows,
    skills: skillRows,
    agents: agentRows,
    builtinAgents: builtin.map((name) => ({ name, used: usage.agent(name) })),
    pluginAgentChecks,
    mcp: mcpRows,
    unused,
    helpers,
    evidence,
  };
}

export type SetupReport = Awaited<ReturnType<typeof setupReport>>;
