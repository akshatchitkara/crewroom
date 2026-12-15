// The local server: stores events, serves the UI and API, accepts hook posts.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, Running } from './core/adapter.ts';
import { costReport } from './core/cost.ts';
import { ROLE_FILE } from './agent-file.ts';
import { keyedHash, loadFingerprintKey } from './core/fingerprint.ts';
import { type Clock, findOnPath, launchKeyFile, newLaunchKey, readRunsConfig, Refused, Runner, saveLaunchKey, sameSecret } from './runs.ts';
import { findAgentFile, setupReport, tePath, toUsedRows } from './setup.ts';
import { hotFiles, promptOutcomes, roleModels, subagentOverlap } from './core/repeats.ts';
import { allowSuggestions, cacheReport, contextOf, hookHealth, missText, startupBaseline, walkCache } from './core/insights.ts';
import type { CrewEvent } from './core/event.ts';
import { RETENTION_DAYS, Store } from './core/store.ts';
import { MARKER, pluginEnabled } from './hooks-install.ts';
import { State } from './core/state.ts';

export interface AppOptions {
  port: number;
  home: string;
  backfillHours: number;
  adapters: Adapter[];
  log?: (msg: string) => void;
  /** Tests only: a clock for run timers (permission timeout, stop escalation). */
  runsClock?: Clock;
  /** Tests only: TokenEconomizer's te command (default: ~/.tokeneconomizer/bin/te). */
  teBin?: string;
}

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const MAX_HOOK_BODY = 1 << 20;
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };

/** A random token in a file only this user can read. Hooks send it; the server checks it. */
export function ensureToken(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, 'token');
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString('hex'), { mode: 0o600 });
  chmodSync(file, 0o600);
  const token = readFileSync(file, 'utf8').trim();
  // curl reads the header from this file, so the token never appears in settings.json.
  const header = join(home, 'hook-header');
  writeFileSync(header, `x-crewroom-token: ${token}\n`, { mode: 0o600 });
  chmodSync(header, 0o600);
  return token;
}

export async function startApp(opts: AppOptions) {
  const log = opts.log ?? (() => {});
  const token = ensureToken(opts.home);
  loadFingerprintKey(opts.home);
  const store = new Store(join(opts.home, 'crewroom.db'));
  const state = new State();
  const clients = new Set<ServerResponse>();
  const backfillMs = opts.backfillHours * 3_600_000;
  const stateFloor = () => new Date(Date.now() - backfillMs).toISOString();
  let changed = false;
  // History views, per range, kept for 30 s (the Inbox asks for 7d while the Cost tab shows another range).
  const costCache = new Map<string, { at: number; body: unknown }>();
  const insightsCache = new Map<string, { at: number; body: unknown }>();
  const cached = (cache: Map<string, { at: number; body: unknown }>, range: string) => {
    const hit = cache.get(range);
    return hit && Date.now() - hit.at < 30_000 ? hit.body : undefined;
  };
  const loading = { running: true, done: 0, total: 0, startedAt: new Date().toISOString(), finishedAt: null as string | null };
  const importStatus = { running: false, done: 0, total: 0, finishedAt: null as string | null, error: null as string | null };

  const pruned = store.prune(RETENTION_DAYS);
  if (pruned) log(`removed ${pruned} events older than ${RETENTION_DAYS} days`);
  for (const e of store.since(stateFloor())) state.apply(e);

  const emit = (e: CrewEvent) => {
    if (!store.insert(e)) return;
    // Old history (from an import) goes to the store for cost and timelines, not to the live board.
    if (e.ts >= stateFloor()) state.apply(e);
    changed = true;
    // costCache and insightsCache are left to expire (30 s): emptying them on every live event
    // made each history request re-read tens of thousands of events while sessions were running.
    // Permission prompts are rare and drive the allow-rule suggestions, so they do refresh insights.
    if (e.kind === 'needs_input') insightsCache.clear();
  };
  const userSettings = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json');

  // A batch of events in one transaction: far faster than one commit per event on a cold start.
  const emitMany = (events: CrewEvent[]) => {
    if (events.length) store.transaction(() => events.forEach(emit));
  };
  const running: Running[] = [];

  // Phase 5: agents started from the page. Off unless the owner ran `crewroom runs on`.
  const launchKey = newLaunchKey();
  let listenPort = opts.port;
  const settingsFiles = (folder: string) => [userSettings(), join(folder, '.claude', 'settings.json'), join(folder, '.claude', 'settings.local.json')];
  const runner = new Runner({
    home: opts.home,
    port: () => listenPort,
    knownFolders: () => [...new Set([...store.knownFolders(), ...[...state.sessions.keys()].map((id) => state.project(id)).filter((p): p is string => !!p)])],
    // The most specific settings file wins, as in Claude Code.
    userDefaultMode: (folder) => {
      let mode: string | undefined;
      for (const f of settingsFiles(folder)) {
        try {
          const m = JSON.parse(readFileSync(f, 'utf8'))?.permissions?.defaultMode;
          if (typeof m === 'string') mode = m;
        } catch {
          // missing or not JSON
        }
      }
      return mode;
    },
    audit: (row) => store.addAction(row),
    spentSince: (ts) => store.runSpendSince(ts),
    hashPrompt: keyedHash,
    clock: opts.runsClock,
    changed: () => {
      changed = true;
    },
  });
  const runsState = () => {
    const status = runner.status();
    return { ...status, list: runner.list(), pending: runner.pendingList() };
  };

  // Clients refetch on "changed", at most twice a second, so a big import cannot flood the page.
  const ticker = setInterval(() => {
    const msg = changed ? 'data: {"type":"changed"}\n\n' : ': ping\n\n';
    changed = false;
    for (const c of clients) c.write(msg);
  }, 500);
  const pruner = setInterval(() => store.prune(RETENTION_DAYS), 6 * 3_600_000);

  // Are crewroom's hooks in Claude Code's settings, or is the crewroom-hooks plugin enabled? Checked at most every 10 s.
  let hooksCache = { at: 0, value: { installed: false, settings: false, plugin: false } };
  const hooksInstalled = () => {
    if (Date.now() - hooksCache.at < 10_000) return hooksCache.value;
    const files = [join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json'), resolve('.claude', 'settings.json'), resolve('.claude', 'settings.local.json')];
    let settings = false;
    let plugin = false;
    for (const f of files) {
      try {
        const text = readFileSync(f, 'utf8');
        settings ||= text.includes(MARKER);
        plugin ||= pluginEnabled(JSON.parse(text));
      } catch {
        // missing or not JSON: not installed there
      }
    }
    hooksCache = { at: Date.now(), value: { installed: settings || plugin, settings, plugin } };
    return hooksCache.value;
  };

  // The plugin and the settings hooks can both be present: the same hook body twice within 5 s counts once.
  const recentHooks = new Map<string, number>();
  const seenRecently = (body: string) => {
    const now = Date.now();
    const key = createHash('sha1').update(body).digest('hex');
    const seen = (recentHooks.get(key) ?? 0) > now - 5_000;
    recentHooks.set(key, now);
    if (recentHooks.size > 500) for (const [k, t] of recentHooks) if (t < now - 5_000) recentHooks.delete(k);
    return seen;
  };

  const send = (res: ServerResponse, code: number, body: unknown, type = 'application/json') => {
    // No framing: no other page can trick a click onto Start or Allow.
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  // Blocks DNS rebinding: a page on another site cannot reach us through a hostname it controls.
  const hostOk = (req: IncomingMessage) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? '');
  // State-changing calls from the page need a custom header (cross-site pages cannot send one
  // without a CORS preflight, which we never grant) and, if present, our own Origin.
  const sameOrigin = (req: IncomingMessage) => {
    if (req.headers['x-crewroom-ui'] !== '1') return false;
    const origin = req.headers.origin;
    return !origin || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  };
  const tokenOk = (req: IncomingMessage) => {
    const got = Buffer.from(String(req.headers['x-crewroom-token'] ?? ''));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const readBody = async (req: IncomingMessage) => {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_HOOK_BODY) return undefined;
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
  };

  const sinceFor = (range: string) => {
    const now = new Date();
    return range === 'today' ? new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
      : range === '7d' ? new Date(now.getTime() - 7 * 86_400_000).toISOString()
      : range === 'all' ? null
      : new Date(now.getTime() - 30 * 86_400_000).toISOString();
  };
  const cost = (range: string) => {
    const since = sinceFor(range);
    const hit = cached(costCache, range);
    if (hit) return hit;
    const events = store.costEvents(since ?? '');
    const usage = events.filter((e) => e.kind === 'usage');
    const sessions = [...new Set(events.map((e) => e.session.id))];
    const body = costReport({ since, usage, latestCost: store.latestCosts(sessions), sessionUsage: store.usageOf(sessions), project: (s) => state.project(s) });
    costCache.set(range, { at: Date.now(), body });
    return body;
  };

  // Allow rules already in the user's settings and the project's, so a covered command is never suggested again.
  const rulesFor = (project: string | undefined) => {
    const files = [userSettings(), ...(project ? [join(project, '.claude', 'settings.json'), join(project, '.claude', 'settings.local.json')] : [])];
    return files.flatMap((f) => {
      try {
        const allow = JSON.parse(readFileSync(f, 'utf8'))?.permissions?.allow;
        return Array.isArray(allow) ? allow.filter((r: unknown): r is string => typeof r === 'string') : [];
      } catch {
        return [];
      }
    });
  };
  const sessionName = (id: string) => {
    const s = state.sessions.get(id);
    return s?.title ?? s?.project?.split(/[\\/]/).filter(Boolean).slice(-2).join('/') ?? id.slice(0, 8);
  };
  // Where a role's agent file lives, if it is a plain file crewroom may offer to change: a project's .claude/agents or the user's.
  // Matched by the frontmatter name:, as Claude Code does, so a renamed file is still found.
  const agentFileFor = (role: string, events: CrewEvent[]) => {
    if (!ROLE_FILE.test(role)) return undefined;
    const projects = [...new Set(events.filter((e) => e.agent?.type === role).map((e) => e.session.project).filter((p): p is string => !!p))];
    for (const project of projects) if (findAgentFile(join(project, '.claude', 'agents'), role)) return { scope: 'project', project };
    if (findAgentFile(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'agents'), role)) return { scope: 'user' };
    return undefined;
  };
  // Phase 4 history views: cache panel, start-up baseline, hook health, allow suggestions.
  const insights = (range: string) => {
    const hit = cached(insightsCache, range);
    if (hit) return hit;
    const since = sinceFor(range) ?? '';
    const day90 = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString();
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
    // One read for every kind the panels need, split here: each kind used to be read and parsed up to twice.
    const events = store.kindsSince(['usage', 'tool.start', 'compact', 'hook'], since);
    const of = (...kinds: string[]) => events.filter((e) => kinds.includes(e.kind));
    const roleEvents = of('usage', 'tool.start').filter((e) => e.agent?.type);
    const body = {
      // Cache figures follow Claude's prompt-cache rules, so other tools are left out.
      cache: cacheReport(of('usage', 'compact').filter((e) => e.runtime === 'claude-code'), sessionName),
      baseline: startupBaseline(store.firstUsages(day90).filter((e) => e.runtime === 'claude-code').map((e) => ({ session: e.session.id, project: e.session.project ?? state.project(e.session.id), ts: e.ts, tokens: contextOf(e.usage!) }))),
      hooks: hookHealth(of('hook', 'tool.start')),
      suggestions: allowSuggestions(store.kindsSince(['needs_input'], week), rulesFor),
      roles: roleModels(roleEvents).map((r) => ({ ...r, agentFile: agentFileFor(r.role, roleEvents) })),
    };
    insightsCache.set(range, { at: Date.now(), body });
    return body;
  };

  // Phase 6: the Setup view, per project, kept for 10 minutes (plugin details are slow to read and rarely change).
  const knownProjects = () => [...new Set([...store.knownFolders(), ...[...state.sessions.keys()].map((id) => state.project(id)).filter((p): p is string => !!p)])];
  const setupCache = new Map<string, { at: number; body: Promise<unknown> }>();
  const setup = (project: string, refresh: boolean) => {
    const hit = setupCache.get(project);
    if (hit && !refresh && Date.now() - hit.at < 600_000) return hit.body;
    const body = setupReport(project, {
      claude: readRunsConfig(opts.home).claudePath ?? findOnPath('claude'),
      te: opts.teBin ?? tePath(),
      used: (since) => toUsedRows(store.usedSince(since)),
      spend: (since) => store.spendSince(since),
      projectOf: (s) => state.project(s),
    });
    setupCache.set(project, { at: Date.now(), body });
    body.catch(() => setupCache.delete(project));
    return body;
  };

  const server = createServer(async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 421, { error: 'wrong host' });
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      // /api/hook is Claude Code; /api/hook/<runtime>[/<event>] is any other tool.
      const hookPath = url.pathname.match(/^\/api\/hook(?:\/([a-z0-9-]+)(?:\/([A-Za-z]+))?)?$/);
      if (req.method === 'POST' && hookPath) {
        if (!tokenOk(req)) return send(res, 401, { error: 'bad token' });
        const target = opts.adapters.find((a) => a.runtime === (hookPath[1] ?? 'claude-code'));
        if (!target?.fromHook) return send(res, 404, { error: 'unknown tool' });
        const body = await readBody(req);
        if (body === undefined) return send(res, 413, { error: 'too large' });
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return send(res, 400, { error: 'not json' });
        }
        if (!seenRecently(`${url.pathname}\n${body}`)) for (const e of target.fromHook(payload, hookPath[2])) emit(e);
        return send(res, 204, '');
      }

      // A run's own permission hook: the run's token, nothing else. Held open until answered.
      const permPath = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/permission$/);
      if (req.method === 'POST' && permPath) {
        const body = await readBody(req);
        if (body === undefined) return send(res, 413, { error: 'too large' });
        let payload: Record<string, any>;
        try {
          payload = JSON.parse(body);
        } catch {
          return send(res, 400, { error: 'not json' });
        }
        const answer = runner.permission(permPath[1], req.headers['x-crewroom-run'], payload && typeof payload === 'object' ? payload : {});
        if (!answer) return send(res, 401, { error: 'bad token' });
        return send(res, 200, await answer);
      }

      // Every other run action: the page's header and Origin, plus the launch key from the link.
      const runPath = url.pathname.match(/^\/api\/(runs(?:\/stop-all|\/continue|\/([0-9a-f-]{36})\/(followup|stop))?|permissions\/([0-9a-f-]{36}))$/);
      if (req.method === 'POST' && runPath) {
        if (!sameOrigin(req) || !sameSecret(req.headers['x-crewroom-key'], launchKey)) return send(res, 403, { error: 'forbidden' });
        const raw = await readBody(req);
        if (raw === undefined) return send(res, 413, { error: 'too large' });
        let body: Record<string, unknown> = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          return send(res, 400, { error: 'not json' });
        }
        if (!body || typeof body !== 'object') body = {};
        try {
          if (runPath[4]) return runner.answer(runPath[4], body.behavior) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'That prompt has already been answered.' });
          if (url.pathname === '/api/runs/stop-all') return send(res, 200, { stopped: runner.stopAll() });
          if (url.pathname === '/api/runs/continue') {
            // The folder and whether it has ended come from what crewroom saw, never from the page.
            const id = String(body.session ?? '');
            const s = state.sessions.get(id);
            if (!s || s.runtime !== 'claude-code') return send(res, 400, { error: 'Only Claude Code sessions crewroom has seen can be continued here.' });
            const run = runner.continueSession({ session: id, folder: s.project, ended: !!s.endedTs, prompt: body.prompt, mode: body.mode, model: body.model });
            return send(res, 202, runner.list().find((r) => r.id === run.id));
          }
          if (runPath[3] === 'stop') return runner.stop(runPath[2]) ? send(res, 200, { ok: true }) : send(res, 409, { error: 'That agent is not running.' });
          if (runPath[3] === 'followup') {
            const run = runner.followup(runPath[2], body.prompt); // once: not inside the find callback below
            return send(res, 202, runner.list().find((r) => r.id === run.id));
          }
          const run = runner.start({ folder: body.folder, prompt: body.prompt, mode: body.mode, model: body.model });
          return send(res, 202, runner.list().find((r) => r.id === run.id));
        } catch (err) {
          if (err instanceof Refused) return send(res, err.code, { error: err.message });
          throw err;
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/import') {
        if (!sameOrigin(req)) return send(res, 403, { error: 'forbidden' });
        if (!importStatus.running) {
          Object.assign(importStatus, { running: true, done: 0, total: 0, error: null });
          void (async () => {
            try {
              await ready; // adapters start in the background; import once they are running
              for (const r of running) await r.importAll((done, total) => Object.assign(importStatus, { done, total }));
              importStatus.finishedAt = new Date().toISOString();
            } catch (err) {
              importStatus.error = String((err as Error)?.message ?? err);
            } finally {
              importStatus.running = false;
              costCache.clear();
              insightsCache.clear();
            }
          })();
        }
        return send(res, 202, importStatus);
      }

      if (req.method !== 'GET') return send(res, 405, { error: 'method' });

      switch (url.pathname) {
        case '/api/ready':
          return send(res, loading.running ? 503 : 200, loading);
        case '/api/state':
          return send(res, 200, { loading, runs: runsState(), sessions: state.snapshot(), hooks: hooksInstalled(), adapters: opts.adapters.map((a) => ({ runtime: a.runtime, label: a.label, experimental: a.experimental, capabilities: a.capabilities, resume: a.resumeCommand('{id}') })), retentionDays: RETENTION_DAYS });
        case '/api/timeline': {
          const session = url.searchParams.get('session');
          if (!session) return send(res, 400, { error: 'session required' });
          const agent = url.searchParams.get('agent');
          const who = agent === null ? undefined : agent === 'lead' ? null : agent;
          const events: (CrewEvent | { kind: 'cache.miss'; ts: string; text: string })[] = store.timeline(session, who, 300);
          // Cache rebuilds are worked out from the session's requests, not stored.
          const { misses } = walkCache(store.sessionKinds(session, ['usage', 'compact']).filter((e) => e.runtime === 'claude-code'));
          for (const m of misses) if (who === undefined || m.agent === who) events.push({ kind: 'cache.miss', ts: m.ts, text: missText(m) });
          events.sort((a, b) => b.ts.localeCompare(a.ts));
          return send(res, 200, events.slice(0, 300));
        }
        case '/api/hot': {
          const project = url.searchParams.get('project');
          if (!project) return send(res, 400, { error: 'project required' });
          return send(res, 200, hotFiles(store.kindsSince(['tool.start'], new Date(Date.now() - 7 * 86_400_000).toISOString()), project));
        }
        case '/api/overlap':
        case '/api/prompts': {
          const session = url.searchParams.get('session');
          if (!session) return send(res, 400, { error: 'session required' });
          return send(res, 200, url.pathname === '/api/overlap' ? subagentOverlap(store.sessionKinds(session, ['tool.start'])) : promptOutcomes(store.sessionKinds(session, ['prompt', 'usage', 'tool.start', 'tool.end'])));
        }
        case '/api/insights':
          return send(res, 200, insights(url.searchParams.get('range') ?? '30d'));
        case '/api/setup': {
          const project = url.searchParams.get('project');
          const projects = knownProjects();
          if (!project) return send(res, 200, { projects });
          // Only folders crewroom has seen sessions in: the page can't point it at any other folder.
          if (!projects.includes(project)) return send(res, 404, { error: 'unknown project' });
          return send(res, 200, await setup(project, url.searchParams.get('refresh') === '1'));
        }
        case '/api/cost':
          return send(res, 200, cost(url.searchParams.get('range') ?? '30d'));
        case '/api/import':
          return send(res, 200, importStatus);
        case '/api/runs': {
          // The form's choices. Folders only when the feature is on.
          const status = runner.status();
          return send(res, 200, { ...runsState(), folders: status.enabled ? runner.knownFoldersList() : [] });
        }
        case '/api/actions': {
          const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days') ?? 7) || 7));
          return send(res, 200, store.actions(new Date(Date.now() - days * 86_400_000).toISOString()));
        }
        case '/api/events':
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          res.write(': hello\n\n');
          clients.add(res);
          req.on('close', () => clients.delete(res));
          return;
      }

      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = normalize(join(WEB, rel));
      if (!file.startsWith(WEB.endsWith(sep) ? WEB : WEB + sep)) return send(res, 404, 'not found', 'text/plain');
      try {
        send(res, 200, await readFile(file), TYPES[extname(file)] ?? 'application/octet-stream');
      } catch {
        send(res, 404, 'not found', 'text/plain');
      }
    } catch (err) {
      log(`request failed: ${String((err as Error)?.message ?? err)}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  listenPort = port;
  // Port 0 is a background copy (crewroom import): its key stays in memory only.
  if (opts.port !== 0) saveLaunchKey(opts.home, port, launchKey);

  // The page is served from here on; recent history is read in the background, with progress.
  const progress = new Map<string, { done: number; total: number }>();
  const ready = (async () => {
    for (const a of opts.adapters) {
      running.push(await a.start(emit, {
        backfillMs,
        offsets: { get: (p) => store.getOffset(p), set: (p, o) => store.setOffset(p, o) },
        emitMany,
        progress: (done, total) => {
          progress.set(a.runtime, { done, total });
          loading.done = [...progress.values()].reduce((n, x) => n + x.done, 0);
          loading.total = [...progress.values()].reduce((n, x) => n + x.total, 0);
          changed = true;
        },
      }));
    }
  })().catch((err) => log(`reading history failed: ${String((err as Error)?.message ?? err)}`)).finally(() => {
    loading.running = false;
    loading.finishedAt = new Date().toISOString();
    changed = true;
  });

  return {
    url: `http://127.0.0.1:${port}`,
    /** The link to open: the launch key rides in the fragment, which is never sent to the server or logged. */
    runner,
    openUrl: `http://127.0.0.1:${port}/#key=${launchKey}`,
    sessions: () => state.sessions.size,
    /** Resolves once the recent history has been read. */
    ready,
    async close() {
      await ready;
      await runner.shutdown();
      try {
        if (opts.port !== 0 && readFileSync(launchKeyFile(opts.home, port), 'utf8').trim() === launchKey) unlinkSync(launchKeyFile(opts.home, port));
      } catch {
        // already gone
      }
      clearInterval(ticker);
      clearInterval(pruner);
      for (const r of running) r.stop();
      for (const c of clients) c.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
