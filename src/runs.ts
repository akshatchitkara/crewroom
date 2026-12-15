// Phase 5: start, steer and stop Claude Code sessions from the console. Off unless the owner turns it on.
// crewroom runs the owner's own `claude -p`; it never widens permissions and logs every action it takes.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandHead } from './core/fingerprint.ts';
import { clip, redact, safePath } from './core/redact.ts';

/** The oldest Claude Code tested: from here `-p` runs start in Manual mode when nothing sets a mode. */
export const MIN_CLAUDE = '2.1.302';
export const MODES = ['settings', 'plan', 'acceptEdits'] as const;
export const MODELS = ['default', 'sonnet', 'opus', 'haiku'] as const;
export type ModeChoice = (typeof MODES)[number];
export type ModelChoice = (typeof MODELS)[number];
export const MAX_PROMPT = 20_000;
export const PERMISSION_WAIT_MS = 10 * 60_000;
/** Flags crewroom must never pass, whatever the input. Checked again before every spawn. */
export const BANNED_FLAGS = ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--allowedTools', '--allowed-tools', '--add-dir', '--bare', '--mcp-config', '--system-prompt', '--append-system-prompt', '--permission-prompt-tool'];
const BANNED_MODES = ['bypassPermissions', 'auto', 'dontAsk'];

export interface RunsConfig {
  enabled: boolean;
  claudePath?: string;
  maxConcurrent: number;
  maxBudgetUsd: number;
  maxTurns: number;
  dailyUsd: number;
}
export const DEFAULT_LIMITS = { maxConcurrent: 2, maxBudgetUsd: 5, maxTurns: 100, dailyUsd: 20 };

export const configPath = (home: string) => join(home, 'config.json');

/** The `runs` part of ~/.crewroom/config.json. CREWROOM_NO_RUNS=1 forces it off. */
export function readRunsConfig(home: string, env = process.env): RunsConfig {
  let raw: Record<string, unknown> = {};
  try {
    raw = (JSON.parse(readFileSync(configPath(home), 'utf8'))?.runs ?? {}) as Record<string, unknown>;
  } catch {
    // no file or not JSON: off
  }
  const num = (v: unknown, d: number, max: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max ? v : d);
  return {
    enabled: raw.enabled === true && env.CREWROOM_NO_RUNS !== '1',
    claudePath: typeof raw.claudePath === 'string' && raw.claudePath ? raw.claudePath : undefined,
    maxConcurrent: Math.floor(num(raw.maxConcurrent, DEFAULT_LIMITS.maxConcurrent, 10)),
    maxBudgetUsd: num(raw.maxBudgetUsd, DEFAULT_LIMITS.maxBudgetUsd, 1_000),
    maxTurns: Math.floor(num(raw.maxTurns, DEFAULT_LIMITS.maxTurns, 10_000)),
    dailyUsd: num(raw.dailyUsd, DEFAULT_LIMITS.dailyUsd, 10_000),
  };
}

/** A random key for run actions from the page. New on every start. */
export const newLaunchKey = () => randomBytes(24).toString('hex');

// One file per port, readable by this user only, so a second crewroom (another port, or the
// background copy `crewroom import` starts) never replaces the key of the console that is running.
export const launchKeyFile = (home: string, port: number) => join(home, `launch-key-${port}`);
export function saveLaunchKey(home: string, port: number, key: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = launchKeyFile(home, port);
  writeFileSync(file, key, { mode: 0o600 });
  chmodSync(file, 0o600);
}
export const readLaunchKey = (home: string, port: number) => {
  try {
    return readFileSync(launchKeyFile(home, port), 'utf8').trim();
  } catch {
    return undefined;
  }
};

export function sameSecret(got: unknown, want: string): boolean {
  const a = Buffer.from(String(got ?? ''));
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function versionAtLeast(version: string, min: string): boolean {
  const p = (v: string) => (v.match(/\d+\.\d+\.\d+/)?.[0] ?? '0.0.0').split('.').map(Number);
  const [a, b] = [p(version), p(min)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** Scripts (the test fakes) run through this Node; anything else is run directly. Never through a shell. */
export function command(path: string, args: string[]): [string, string[]] {
  return /\.(c|m)?(j|t)s$/.test(path) ? [process.execPath, [path, ...args]] : [path, args];
}

/** `claude --version`, once per path. Undefined when it can't be run. */
export function claudeVersion(path: string): string | undefined {
  const [cmd, args] = command(path, ['--version']);
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  return r.status === 0 ? r.stdout.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
}

/** `claude` on the PATH, if any. */
export function findOnPath(name = 'claude', env = process.env): string | undefined {
  const dirs = (env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const d of dirs) for (const n of names) if (existsSync(join(d, n))) return join(d, n);
  return undefined;
}

/** "Your settings" never means bypass or auto: those fall back to Manual. */
export function modeFlag(choice: ModeChoice, userDefaultMode: string | undefined): string | undefined {
  if (choice === 'plan' || choice === 'acceptEdits') return choice;
  return userDefaultMode && BANNED_MODES.includes(userDefaultMode) ? 'manual' : undefined;
}

/** The run's only settings: one http PermissionRequest hook back to crewroom, with a token for this run alone. */
export function runSettings(port: number, runId: string): string {
  return JSON.stringify({
    hooks: {
      PermissionRequest: [{ matcher: '*', hooks: [{ type: 'http', url: `http://127.0.0.1:${port}/api/runs/${runId}/permission`, headers: { 'x-crewroom-run': '$CREWROOM_RUN_TOKEN' }, allowedEnvVars: ['CREWROOM_RUN_TOKEN'], timeout: 600 }] }],
    },
  });
}

export interface ArgsInput {
  sessionId: string;
  resume: boolean;
  /** With resume: continue as a copy under a new session ID, so the original is never written to. */
  fork?: boolean;
  mode?: string;
  model: ModelChoice;
  budgetUsd: number;
  maxTurns: number;
  settings: string;
}

/** The argument list for one run. The prompt is never here: it goes on stdin. */
export function buildArgs(i: ArgsInput): string[] {
  const args = ['-p', ...(i.resume ? ['--resume', i.sessionId, ...(i.fork ? ['--fork-session'] : [])] : ['--session-id', i.sessionId]), '--output-format', 'stream-json', '--verbose', '--max-budget-usd', String(i.budgetUsd), '--max-turns', String(i.maxTurns), '--settings', i.settings];
  if (i.mode) args.push('--permission-mode', i.mode);
  if (i.model !== 'default') args.push('--model', i.model);
  assertSafeArgs(args);
  return args;
}

export function assertSafeArgs(args: string[]) {
  for (const [n, a] of args.entries()) {
    if (BANNED_FLAGS.some((f) => a === f || a.startsWith(`${f}=`))) throw new Error(`refusing to pass ${a}`);
    if (a === '--permission-mode' && BANNED_MODES.includes(args[n + 1] ?? '')) throw new Error(`refusing permission mode ${args[n + 1]}`);
    if (a.startsWith('--permission-mode=')) throw new Error('refusing --permission-mode=');
  }
}

/** What a permission prompt shows: the tool and a redacted command head or file path, never the full command. */
export function permissionSummary(payload: Record<string, any>): { tool: string; detail?: string } {
  const tool = typeof payload.tool_name === 'string' ? clip(payload.tool_name, 80) : 'tool';
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  if (typeof input.command === 'string') return { tool, detail: commandHead(redact(input.command)) ?? 'a command' };
  const path = [input.file_path, input.path, input.notebook_path].find((p): p is string => typeof p === 'string');
  if (path) return { tool, detail: clip(redact(safePath(path)), 200) };
  if (typeof input.url === 'string') return { tool, detail: clip(redact(input.url), 200) };
  return { tool };
}

export const decision = (behavior: 'allow' | 'deny', message?: string) => ({
  hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: behavior === 'allow' ? { behavior } : { behavior, message: message ?? 'Denied in crewroom' } },
});

export interface ActionRow {
  ts?: string;
  action: string;
  run?: string;
  session?: string;
  folder?: string;
  tool?: string;
  detail?: string;
  mode?: string;
  model?: string;
  result?: string;
  costUsd?: number;
  promptLen?: number;
  promptHash?: string;
}

export interface Pending {
  id: string;
  run: string;
  session: string;
  folder: string;
  tool: string;
  detail?: string;
  since: string;
  answer: (behavior: 'allow' | 'deny', why: string) => void;
}

export interface Run {
  id: string;
  session: string;
  folder: string;
  mode: ModeChoice;
  model: ModelChoice;
  started: string;
  ended?: string;
  status: 'running' | 'stopping' | 'done' | 'failed' | 'stopped';
  /** Part B: a session started elsewhere, continued here in place (ended) or as a copy. */
  continued?: { from: string; copy: boolean };
  costUsd?: number;
  turns?: number;
  denied?: number;
  error?: string;
  /** The process of the current turn; follow-ups start a new one. */
  child?: ChildProcess;
  token: string;
  stderr: string[];
}

export interface Clock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (t: unknown) => void;
}
const realClock: Clock = { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout) };

export interface RunnerDeps {
  home: string;
  port: () => number;
  /** Folders the owner has used Claude Code in, from their own transcripts. */
  knownFolders: () => string[];
  /** The owner's own defaultMode, from their settings, if any. */
  userDefaultMode: (folder: string) => string | undefined;
  audit: (row: ActionRow) => void;
  /** Cost of runs crewroom started since a time, from the audit log. */
  spentSince: (ts: string) => number;
  hashPrompt: (prompt: string) => string;
  changed: () => void;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
}

export type StartInput = { folder: unknown; prompt: unknown; mode: unknown; model: unknown };
export class Refused extends Error {
  readonly code: number;
  constructor(message: string, code = 400) {
    super(message);
    this.code = code;
  }
}

export class Runner {
  readonly runs = new Map<string, Run>();
  readonly pending = new Map<string, Pending>();
  private versionCache = new Map<string, string | undefined>();
  private clock: Clock;
  private d: RunnerDeps;
  constructor(d: RunnerDeps) {
    this.d = d;
    this.clock = d.clock ?? realClock;
  }

  config() {
    return readRunsConfig(this.d.home, this.d.env);
  }

  /** On, with a usable CLI; otherwise why not. */
  status(): { enabled: boolean; reason?: string; limits?: Omit<RunsConfig, 'enabled' | 'claudePath'>; version?: string } {
    const c = this.config();
    const { enabled: _e, claudePath: _p, ...limits } = c;
    if (!c.enabled) return { enabled: false, reason: (this.d.env ?? process.env).CREWROOM_NO_RUNS === '1' ? 'Starting agents is turned off on this machine (CREWROOM_NO_RUNS).' : 'Starting agents is off. To turn it on, run npx crewroom runs on.' };
    const path = c.claudePath ?? findOnPath('claude', this.d.env);
    if (!path) return { enabled: false, reason: 'Claude Code was not found. Run npx crewroom runs on to give its path.' };
    if (!this.versionCache.has(path)) this.versionCache.set(path, claudeVersion(path));
    const version = this.versionCache.get(path);
    if (!version) return { enabled: false, reason: `Could not run ${path} --version.` };
    if (!versionAtLeast(version, MIN_CLAUDE)) return { enabled: false, reason: `Claude Code ${version} is too old for starting agents; ${MIN_CLAUDE} or newer is needed.`, version };
    return { enabled: true, limits, version };
  }

  private claudePath() {
    return this.config().claudePath ?? findOnPath('claude', this.d.env)!;
  }

  /** Exact match against the known list, after resolving links, so `..` or a link can't step outside it. */
  checkFolder(folder: unknown): string {
    if (typeof folder !== 'string' || !folder || folder.length > 4096) throw new Refused('Pick a project folder from the list.');
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      throw new Refused('That folder does not exist any more.');
    }
    const known = new Set(this.d.knownFolders().flatMap((f) => {
      try {
        return [realpathSync(f)];
      } catch {
        return [];
      }
    }));
    if (folder !== real && !this.d.knownFolders().includes(folder)) throw new Refused('Pick a project folder from the list.');
    if (!known.has(real)) throw new Refused('Pick a project folder from the list.');
    return real;
  }

  /** The folders the form offers: known ones that still exist, by their real path. */
  knownFoldersList(): string[] {
    const out = new Set<string>();
    for (const f of this.d.knownFolders()) {
      try {
        out.add(realpathSync(f));
      } catch {
        // gone
      }
    }
    return [...out];
  }

  private checkLimits() {
    const c = this.config();
    const active = [...this.runs.values()].filter((r) => r.status === 'running' || r.status === 'stopping').length;
    if (active >= c.maxConcurrent) throw new Refused(`${active} agents are already running; the limit is ${c.maxConcurrent}. Stop one first.`, 429);
    const midnight = new Date(this.clock.now());
    midnight.setHours(0, 0, 0, 0);
    const spent = this.d.spentSince(midnight.toISOString());
    if (spent >= c.dailyUsd) throw new Refused(`Agents started from crewroom have used about $${spent.toFixed(2)} today; the daily limit is $${c.dailyUsd}.`, 429);
  }

  private checkPrompt(prompt: unknown): string {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Refused('Write a prompt.');
    if (prompt.length > MAX_PROMPT) throw new Refused(`The prompt is longer than ${MAX_PROMPT} characters.`);
    return prompt;
  }

  start(input: StartInput): Run {
    const status = this.status();
    if (!status.enabled) throw new Refused(status.reason ?? 'Starting agents is off.', 403);
    const folder = this.checkFolder(input.folder);
    const prompt = this.checkPrompt(input.prompt);
    if (!MODES.includes(input.mode as ModeChoice)) throw new Refused('Unknown permission mode.');
    if (!MODELS.includes(input.model as ModelChoice)) throw new Refused('Unknown model.');
    try {
      this.checkLimits();
    } catch (err) {
      this.d.audit({ action: 'run.start', folder, mode: String(input.mode), model: String(input.model), result: `refused: ${(err as Error).message}`, promptLen: prompt.length, promptHash: this.d.hashPrompt(prompt) });
      throw err;
    }
    const run: Run = { id: randomUUID(), session: randomUUID(), folder, mode: input.mode as ModeChoice, model: input.model as ModelChoice, started: new Date(this.clock.now()).toISOString(), status: 'running', token: randomBytes(24).toString('hex'), stderr: [] };
    this.runs.set(run.id, run);
    this.spawnTurn(run, prompt, false, 'run.start');
    return run;
  }

  /**
   * Part B: continue a session started elsewhere. In place only when it has ended (its SessionEnd was seen);
   * otherwise as a copy (--fork-session), because two processes on one session lose messages.
   */
  continueSession(input: { session: string; folder: string | undefined; ended: boolean; prompt: unknown; mode: unknown; model: unknown }): Run {
    const status = this.status();
    if (!status.enabled) throw new Refused(status.reason ?? 'Starting agents is off.', 403);
    if (!/^[0-9a-f-]{36}$/i.test(input.session)) throw new Refused('Only Claude Code sessions can be continued here.');
    const existing = [...this.runs.values()].find((r) => r.session === input.session);
    if (existing) throw new Refused('This session was started from crewroom: use its follow-up box in the Timeline.', 409);
    const folder = this.checkFolder(input.folder);
    const prompt = this.checkPrompt(input.prompt);
    if (!MODES.includes(input.mode as ModeChoice)) throw new Refused('Unknown permission mode.');
    if (!MODELS.includes(input.model as ModelChoice)) throw new Refused('Unknown model.');
    this.checkLimits();
    const copy = !input.ended;
    const run: Run = { id: randomUUID(), session: input.session, folder, mode: input.mode as ModeChoice, model: input.model as ModelChoice, started: new Date(this.clock.now()).toISOString(), status: 'running', token: randomBytes(24).toString('hex'), stderr: [], continued: { from: input.session, copy } };
    this.runs.set(run.id, run);
    this.spawnTurn(run, prompt, true, 'run.continue', copy);
    return run;
  }

  /** A follow-up is a new `--resume` run, offered only once the last turn's process has exited. */
  followup(runId: string, promptIn: unknown): Run {
    const run = this.runs.get(runId);
    if (!run) throw new Refused('No such run.', 404);
    const status = this.status();
    if (!status.enabled) throw new Refused(status.reason ?? 'Starting agents is off.', 403);
    // The run's own finished mark (set on 'close'), not exitCode, which may not be set yet at that point.
    if (run.child && !(run.child as ChildProcess & { finished?: boolean }).finished) throw new Refused('This agent is still working. Wait for it to finish its turn.', 409);
    const prompt = this.checkPrompt(promptIn);
    this.checkFolder(run.folder);
    this.checkLimits();
    Object.assign(run, { status: 'running', ended: undefined, error: undefined, token: randomBytes(24).toString('hex'), stderr: [] });
    this.spawnTurn(run, prompt, true, 'run.followup');
    return run;
  }

  private spawnTurn(run: Run, prompt: string, resume: boolean, action: string, fork = false) {
    const c = this.config();
    const mode = modeFlag(run.mode, this.d.userDefaultMode(run.folder));
    const args = buildArgs({ sessionId: run.session, resume, fork, mode, model: run.model, budgetUsd: c.maxBudgetUsd, maxTurns: c.maxTurns, settings: runSettings(this.d.port(), run.id) });
    const [cmd, argv] = command(this.claudePath(), args);
    const child = spawn(cmd, argv, {
      cwd: run.folder,
      env: { ...(this.d.env ?? process.env), CREWROOM_RUN_TOKEN: run.token },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // its own process group, so Stop reaches the whole tree
      windowsHide: true,
    });
    run.child = child;
    this.d.audit({ action, run: run.id, session: run.session, folder: run.folder, mode: mode ?? 'your settings', model: run.model, result: fork ? `started as a copy of ${run.session}` : 'started', promptLen: prompt.length, promptHash: this.d.hashPrompt(prompt) });
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
    let buf = '';
    // Only the result line is kept; everything else on stdout is read and dropped.
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const isResult = line.includes('"type":"result"');
        // A copy gets a new session ID: take it from the first line that names one.
        if (!isResult && !(fork && line.includes('"session_id"'))) continue;
        try {
          const r = JSON.parse(line);
          if (fork && typeof r.session_id === 'string' && /^[0-9a-f-]{36}$/i.test(r.session_id) && r.session_id !== run.continued?.from) {
            run.session = r.session_id;
            fork = false;
            this.d.changed();
          }
          if (r.type !== 'result') continue;
          if (typeof r.total_cost_usd === 'number') run.costUsd = (run.costUsd ?? 0) + r.total_cost_usd;
          if (typeof r.num_turns === 'number') run.turns = (run.turns ?? 0) + r.num_turns;
          if (Array.isArray(r.permission_denials)) run.denied = (run.denied ?? 0) + r.permission_denials.length;
          if (r.is_error) run.error = clip(redact(String(r.subtype ?? 'error')), 200);
          (run as Run & { lastCost?: number }).lastCost = typeof r.total_cost_usd === 'number' ? r.total_cost_usd : undefined;
        } catch {
          // not a whole JSON line: ignore
        }
      }
      if (buf.length > 1 << 20) buf = ''; // a giant line with no end: drop it
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const l of chunk.toString('utf8').split('\n')) if (l.trim()) run.stderr.push(clip(redact(l), 300));
      if (run.stderr.length > 20) run.stderr.splice(0, run.stderr.length - 20);
    });
    child.on('error', (err) => {
      run.status = 'failed';
      run.error = clip(redact(err.message), 200);
      this.finish(run, child, null);
    });
    // 'close', not 'exit': exit can fire before the last stdout line (the result, with its cost) has been read.
    child.on('close', (code) => this.finish(run, child, code));
    this.d.changed();
  }

  private finish(run: Run, child: ChildProcess, code: number | null) {
    if ((child as ChildProcess & { finished?: boolean }).finished) return;
    (child as ChildProcess & { finished?: boolean }).finished = true;
    const timers = (child as ChildProcess & { timers?: unknown[] }).timers ?? [];
    for (const t of timers) this.clock.clearTimeout(t);
    for (const p of this.pending.values()) if (p.run === run.id) p.answer('deny', 'The agent stopped');
    run.ended = new Date(this.clock.now()).toISOString();
    if (run.status === 'stopping') run.status = 'stopped';
    else if (run.status === 'running') run.status = code === 0 && !run.error ? 'done' : 'failed';
    if (run.status === 'failed' && !run.error) run.error = run.stderr.at(-1) ?? `exited with code ${code}`;
    const last = (run as Run & { lastCost?: number }).lastCost;
    this.d.audit({ action: 'run.exit', run: run.id, session: run.session, folder: run.folder, result: `${run.status}${code === null ? '' : ` (exit ${code})`}${run.error ? `: ${run.error}` : ''}`, costUsd: last });
    (run as Run & { lastCost?: number }).lastCost = undefined;
    this.d.changed();
  }

  /** SIGINT ends the turn cleanly; SIGTERM after 10 s; the whole process tree is killed after 20 s. */
  stop(runId: string, action = 'run.stop'): boolean {
    const run = this.runs.get(runId);
    const child = run?.child;
    if (!run || !child || child.exitCode !== null || child.signalCode !== null || (child as ChildProcess & { finished?: boolean }).finished) return false;
    if (run.status === 'stopping') return true;
    run.status = 'stopping';
    this.d.audit({ action, run: run.id, session: run.session, folder: run.folder, result: 'stopping' });
    for (const p of this.pending.values()) if (p.run === run.id) p.answer('deny', 'The agent was stopped in crewroom');
    const signal = (sig: NodeJS.Signals) => {
      if ((child as ChildProcess & { finished?: boolean }).finished) return;
      try {
        if (process.platform === 'win32') {
          if (sig === 'SIGKILL') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          else child.kill(sig);
        } else process.kill(-child.pid!, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    signal('SIGINT');
    (child as ChildProcess & { timers?: unknown[] }).timers = [this.clock.setTimeout(() => signal('SIGTERM'), 10_000), this.clock.setTimeout(() => signal('SIGKILL'), 20_000)];
    this.d.changed();
    return true;
  }

  stopAll(action = 'run.stop_all'): number {
    let n = 0;
    for (const r of this.runs.values()) if (this.stop(r.id, action)) n++;
    return n;
  }

  /** When crewroom stops, its runs stop too (D9): SIGINT, then the whole tree is killed after `graceMs`. */
  async shutdown(graceMs = 5_000) {
    const alive = () => [...this.runs.values()].map((r) => r.child).filter((c): c is ChildProcess => !!c && !(c as ChildProcess & { finished?: boolean }).finished);
    if (!alive().length) return;
    this.stopAll('run.stop_all');
    const until = Date.now() + graceMs;
    while (alive().length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    for (const c of alive()) {
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-c.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }

  /** The run's own hook: held open until the owner answers, 10 minutes pass, or the run stops. */
  permission(runId: string, token: unknown, payload: Record<string, any>): Promise<ReturnType<typeof decision>> | undefined {
    const run = this.runs.get(runId);
    if (!run || !sameSecret(token, run.token)) return undefined;
    if (run.status !== 'running') return Promise.resolve(decision('deny', 'The agent was stopped in crewroom'));
    const { tool, detail } = permissionSummary(payload);
    return new Promise((resolve) => {
      const id = randomUUID();
      const timer = this.clock.setTimeout(() => entry.answer('deny', 'timeout'), PERMISSION_WAIT_MS);
      const entry: Pending = {
        id, run: run.id, session: run.session, folder: run.folder, tool, detail, since: new Date(this.clock.now()).toISOString(),
        answer: (behavior, why) => {
          if (!this.pending.delete(id)) return;
          this.clock.clearTimeout(timer);
          const action = why === 'timeout' ? 'permission.timeout' : `permission.${behavior}`;
          this.d.audit({ action, run: run.id, session: run.session, folder: run.folder, tool, detail, result: why === 'timeout' ? 'denied: no answer in 10 minutes' : why });
          resolve(decision(behavior, why === 'timeout' ? 'No answer from the person in crewroom' : behavior === 'deny' ? why : undefined));
          this.d.changed();
        },
      };
      this.pending.set(id, entry);
      this.d.changed();
    });
  }

  answer(pendingId: string, behavior: unknown): boolean {
    const p = this.pending.get(pendingId);
    if (!p || (behavior !== 'allow' && behavior !== 'deny')) return false;
    p.answer(behavior, behavior === 'allow' ? 'allowed once in crewroom' : 'Denied in crewroom');
    return true;
  }

  /** What the page may see: no tokens, no prompts, no process handles. */
  list() {
    return [...this.runs.values()].map((r) => ({ id: r.id, session: r.session, continued: r.continued, folder: r.folder, mode: r.mode, model: r.model, started: r.started, ended: r.ended, status: r.status, costUsd: r.costUsd, turns: r.turns, denied: r.denied, error: r.error, canFollowUp: r.status !== 'running' && r.status !== 'stopping' }));
  }
  pendingList() {
    return [...this.pending.values()].map(({ answer: _a, ...p }) => p);
  }
}
