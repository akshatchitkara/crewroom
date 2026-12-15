// Folds events into the board's view of sessions and agents. Duplicate events
// are dropped earlier, by the store, so apply() sees each event once.
import type { CrewEvent } from './event.ts';
import { cacheTtl, classifyRequest, contextOf, type MissCause, missText, type PrevRequest, rereadUsd } from './insights.ts';
import { contextWindow, estimateUsd } from './prices.ts';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const HOUR = 3_600_000;
export const CONFLICT_MS = 10 * 60_000;
export const AWAY_GAP_MS = 5 * 60_000;
export const LOOP_AT = 3;

export type Status = 'working' | 'waiting' | 'idle' | 'ended';

export interface Worker {
  id: string;
  type?: string;
  description?: string;
  lastTool?: { name: string; summary?: string; files?: string[] };
  openTools: number;
  lastTs: string;
  stoppedTs?: string;
  /** Phase 4: the previous request, for cache misses; the same command failing; the same tests failing. */
  prev?: PrevRequest;
  compacted?: boolean;
  fail?: { hash: string; head: string; n: number; ts: string };
  testRun?: { passed: number; failed: number; n: number; ts: string };
}

export interface SessionView {
  id: string;
  runtime: string;
  project?: string;
  branch?: string;
  title?: string;
  model?: string;
  lastTs: string;
  tokens: { in: number; out: number; cacheRead: number; cacheWrite: number };
  costUsd?: number;
  needs?: { type: string; text?: string; ts: string };
  tests?: { passed: number; failed: number; ts: string };
  endedTs?: string;
  lead: Worker;
  agents: Record<string, Worker>;
  /** Phase 4 signals. */
  misses: { ts: string; agent: string | null; cause: MissCause; usd?: number; text: string }[];
  cache?: { ts: string; ttlMs: number; tokens: number; model?: string };
  context?: { tokens: number; model?: string };
  compactions: number;
  lastPromptTs?: string;
  /** Last real activity (titles and cost records have no time of their own, so they do not count). */
  lastActivityTs?: string;
  away: boolean;
  awaySpend: { ts: string; usd: number }[];
}

export const WORKING_MS = 20_000;
export const OPEN_TOOL_MS = 10 * 60_000;

export class State {
  sessions = new Map<string, SessionView>();
  edits: { ts: string; file: string; project: string; session: string; agent: string | null }[] = [];

  apply(e: CrewEvent): void {
    const s = this.session(e);
    const w = e.agent ? this.agent(s, e) : s.lead;
    s.project ??= e.session.project;
    if (e.session.branch) s.branch = e.session.branch;
    if (e.model && !e.agent) s.model = e.model;
    const activity = e.kind !== 'agent.stop' && e.kind !== 'cost' && e.kind !== 'title' && e.kind !== 'session.end';
    const prevActivity = s.lastActivityTs ?? e.ts;
    if (activity) {
      if (e.ts > s.lastTs) s.lastTs = e.ts;
      if (!s.lastActivityTs || e.ts > s.lastActivityTs) s.lastActivityTs = e.ts;
      if (e.ts > w.lastTs) w.lastTs = e.ts;
      // Activity after a stop means the agent (or session) was resumed.
      if (w.stoppedTs && e.ts > w.stoppedTs) w.stoppedTs = undefined;
      if (s.endedTs && e.ts > s.endedTs) s.endedTs = undefined;
    }

    switch (e.kind) {
      case 'tool.start':
        w.openTools++;
        if (e.tool) w.lastTool = { name: e.tool.name, summary: e.tool.summary, files: e.tool.files };
        if (e.tool?.cmd && w.fail && w.fail.hash !== e.tool.cmd.hash) w.fail = undefined; // a different command
        if (e.tool && EDIT_TOOLS.has(e.tool.name) && e.tool.files) {
          const project = e.session.project ?? s.project ?? '';
          for (const file of e.tool.files) this.edits.push({ ts: e.ts, file, project, session: s.id, agent: e.agent?.id ?? null });
          if (this.edits.length > 1000) this.edits.splice(0, this.edits.length - 1000);
        }
        this.clearNeeds(s, e);
        break;
      case 'tool.end':
        w.openTools = Math.max(0, w.openTools - 1);
        if (e.tests) s.tests = { ...e.tests, ts: e.ts };
        if (e.tool?.cmd) {
          const c = e.tool.cmd;
          w.fail = e.tool.ok === false ? (w.fail?.hash === c.hash ? { ...w.fail, n: w.fail.n + 1, ts: e.ts } : { hash: c.hash, head: c.head, n: 1, ts: e.ts }) : undefined;
        }
        if (e.tests) {
          const t = w.testRun;
          w.testRun = e.tests.failed > 0 ? (t && t.passed === e.tests.passed && t.failed === e.tests.failed ? { ...t, n: t.n + 1, ts: e.ts } : { ...e.tests, n: 1, ts: e.ts }) : undefined;
        }
        this.clearNeeds(s, e);
        break;
      case 'prompt':
        this.clearNeeds(s, e);
        if (!e.agent) {
          s.lastPromptTs = e.ts;
          s.away = false;
          // A new instruction: earlier loops no longer count.
          for (const x of [s.lead, ...Object.values(s.agents)]) x.fail = x.testRun = undefined;
        }
        break;
      case 'compact':
        w.compacted = true;
        if (!e.agent) s.compactions++;
        break;
      case 'needs_input':
        if (e.needs && (!s.needs || e.ts >= s.needs.ts)) s.needs = { ...e.needs, ts: e.ts };
        break;
      case 'usage':
        if (e.usage) {
          for (const k of ['in', 'out', 'cacheRead', 'cacheWrite'] as const) s.tokens[k] += e.usage[k];
          this.usage(s, w, e, prevActivity);
        }
        break;
      case 'cost':
        if (typeof e.costUsd === 'number') s.costUsd = Math.max(s.costUsd ?? 0, e.costUsd);
        break;
      case 'title':
        if (e.text && !e.agent) s.title = e.text;
        break;
      case 'agent.stop':
        if (!w.stoppedTs || e.ts > w.stoppedTs) w.stoppedTs = e.ts;
        w.openTools = 0;
        break;
      case 'session.end':
        s.endedTs = e.ts;
        s.needs = undefined;
        break;
    }
  }

  status(w: Worker, s: SessionView, now = Date.now()): Status {
    if (w === s.lead ? s.endedTs : w.stoppedTs) return 'ended';
    if (w === s.lead && s.needs) return 'waiting';
    const age = now - Date.parse(w.lastTs);
    if (age < WORKING_MS || (w.openTools > 0 && age < OPEN_TOOL_MS)) return 'working';
    return 'idle';
  }

  snapshot(now = Date.now()) {
    return [...this.sessions.values()]
      .sort((a, b) => b.lastTs.localeCompare(a.lastTs))
      .map((s) => {
        const agents = Object.values(s.agents)
          .sort((a, b) => b.lastTs.localeCompare(a.lastTs))
          .map((a) => ({ ...a, status: this.status(a, s, now) }));
        const lead = this.status(s.lead, s, now);
        // A session is working while any of its agents is, even if the lead is waiting on them.
        const status: Status = lead === 'idle' && agents.some((a) => a.status === 'working') ? 'working' : lead;
        const { misses, awaySpend, ...rest } = s;
        return { ...rest, status, leadStatus: lead, agents, signals: this.signals(s, now) };
      });
  }

  /** Cache misses, warm-cache clock, context size and spending while you are away. */
  private usage(s: SessionView, w: Worker, e: CrewEvent, prevActivity: string) {
    const u = e.usage!;
    const c = classifyRequest(w.prev, e.ts, e.model, u, !!w.compacted);
    const ttlMs = cacheTtl(u, w.prev?.ttlMs);
    if (c.kind === 'miss' && e.runtime === 'claude-code') {
      s.misses.push({ ts: e.ts, agent: e.agent?.id ?? null, cause: c.cause, usd: c.usd, text: missText({ ...c, ttlMs: w.prev!.ttlMs }) });
      if (s.misses.length > 200) s.misses.splice(0, s.misses.length - 200);
    }
    w.prev = { ts: e.ts, model: e.model ?? w.prev?.model, ttlMs };
    w.compacted = false;
    if (!e.agent && contextOf(u) >= 1024) {
      s.context = { tokens: contextOf(u), model: e.model ?? s.model };
      if (e.runtime === 'claude-code') s.cache = { ts: e.ts, ttlMs, tokens: contextOf(u), model: e.model ?? s.model };
    }
    // Woke up with nobody asking: more than 5 minutes after the last activity, and no prompt since then.
    if (Date.parse(e.ts) - Date.parse(prevActivity) > AWAY_GAP_MS && (!s.lastPromptTs || s.lastPromptTs <= prevActivity) && !s.needs) s.away = true;
    if (s.away) {
      const usd = estimateUsd(e.model, u);
      if (usd !== undefined) s.awaySpend.push({ ts: e.ts, usd });
      if (s.awaySpend.length > 500) s.awaySpend.splice(0, s.awaySpend.length - 500);
    }
  }

  /** What phase 4 shows for one session at time now. */
  signals(s: SessionView, now: number) {
    const hourAgo = new Date(now - HOUR).toISOString();
    const recentMisses = s.misses.filter((m) => m.ts >= hourAgo);
    const looping = [s.lead, ...Object.values(s.agents)].flatMap((w) => {
      if (w.stoppedTs) return [];
      const who = w === s.lead ? null : w.id;
      const out: { agent: string | null; role: string; text: string; ts: string }[] = [];
      if (w.fail && w.fail.n >= LOOP_AT) out.push({ agent: who, role: w.type ?? (who ? 'sub-agent' : 'lead'), text: `Same command failed ${w.fail.n} times in a row (${w.fail.head})`, ts: w.fail.ts });
      if (w.testRun && w.testRun.n >= LOOP_AT) out.push({ agent: who, role: w.type ?? (who ? 'sub-agent' : 'lead'), text: `Same tests failing ${w.testRun.n} runs in a row (${w.testRun.failed} failed)`, ts: w.testRun.ts });
      return out;
    });
    const since = new Date(now - CONFLICT_MS).toISOString();
    const recent = this.edits.filter((x) => x.ts >= since);
    const conflicts: { file: string; withSession: string; withAgent: string | null; ts: string }[] = [];
    for (const mine of recent.filter((x) => x.session === s.id)) {
      for (const other of recent) {
        if (other.file !== mine.file || other.project !== mine.project || (other.session === mine.session && other.agent === mine.agent)) continue;
        if (Math.abs(Date.parse(other.ts) - Date.parse(mine.ts)) > CONFLICT_MS) continue;
        if (!conflicts.some((c) => c.file === mine.file && c.withSession === other.session && c.withAgent === other.agent)) conflicts.push({ file: mine.file, withSession: other.session, withAgent: other.agent, ts: other.ts > mine.ts ? other.ts : mine.ts });
      }
    }
    const away = s.awaySpend.filter((x) => x.ts >= hourAgo);
    const lastAway = away.at(-1);
    const idleUsdHour = s.away && lastAway && now - Date.parse(lastAway.ts) < 15 * 60_000 ? away.reduce((n, x) => n + x.usd, 0) : undefined;
    const window = contextWindow(s.context?.model);
    return {
      cacheMissesHour: recentMisses.length,
      cacheMissUsdHour: recentMisses.reduce((n, m) => n + (m.usd ?? 0), 0),
      looping,
      conflicts,
      idleUsdHour,
      compactions: s.compactions,
      context: s.context ? { tokens: s.context.tokens, window, pct: window ? Math.round((100 * s.context.tokens) / window) : undefined } : undefined,
      cache: s.cache ? { ts: s.cache.ts, ttlMs: s.cache.ttlMs, tokens: s.cache.tokens, rereadUsd: rereadUsd(s.cache.model, s.cache.tokens, s.cache.ttlMs) } : undefined,
    };
  }

  project(session: string): string | undefined {
    return this.sessions.get(session)?.project;
  }

  private clearNeeds(s: SessionView, e: CrewEvent) {
    if (s.needs && e.ts >= s.needs.ts && !e.agent) s.needs = undefined;
  }

  private session(e: CrewEvent): SessionView {
    let s = this.sessions.get(e.session.id);
    if (!s) {
      s = {
        id: e.session.id,
        runtime: e.runtime,
        lastTs: e.ts,
        tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
        misses: [],
        compactions: 0,
        away: false,
        awaySpend: [],
        lead: { id: 'lead', openTools: 0, lastTs: e.ts },
        agents: {},
      };
      this.sessions.set(e.session.id, s);
    }
    return s;
  }

  private agent(s: SessionView, e: CrewEvent): Worker {
    const a = e.agent!;
    let w = s.agents[a.id];
    if (!w) w = s.agents[a.id] = { id: a.id, openTools: 0, lastTs: e.ts };
    w.type ??= a.type;
    w.description ??= a.description;
    return w;
  }
}
