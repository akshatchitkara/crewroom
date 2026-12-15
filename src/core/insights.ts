// Phase 4: where agents spend tokens for nothing. Pure functions over stored events,
// shared by the live board (state.ts) and the history views (/api/insights).
// No model is ever called; every figure comes from data crewroom already has.
import type { CrewEvent } from './event.ts';
import { allowRuleFor } from './fingerprint.ts';
import { priceFor } from './prices.ts';

export const CACHE_5M = 5 * 60_000;
export const CACHE_1H = 60 * 60_000;
type Usage = NonNullable<CrewEvent['usage']>;

export const contextOf = (u: Usage) => u.in + u.cacheRead + u.cacheWrite;

/** How long this request's cache lasts: 1 hour if it wrote 1-hour cache, else 5 minutes; a pure read keeps the previous length. */
export function cacheTtl(u: Usage, previous = CACHE_5M): number {
  if (u.cacheWrite <= 0) return previous;
  return (u.cacheWrite1h ?? 0) > 0 ? CACHE_1H : CACHE_5M;
}

/** Dollars a cold rebuild cost over a warm read of the same tokens; undefined when the model has no known price. */
export function missCostUsd(model: string | undefined, u: Usage): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const w1h = Math.min(u.cacheWrite1h ?? 0, u.cacheWrite);
  const w5m = u.cacheWrite - w1h;
  return Math.max(0, w5m * p.input * 1.25 + w1h * p.input * 2 - u.cacheWrite * p.cacheRead) / 1e6;
}

/** Dollars to write a context of this size into the cache again. */
export function rereadUsd(model: string | undefined, tokens: number, ttlMs: number): number | undefined {
  const p = priceFor(model);
  return p ? (tokens * p.input * (ttlMs >= CACHE_1H ? 2 : 1.25)) / 1e6 : undefined;
}

export type MissCause = 'idle' | 'model' | 'compaction' | 'unknown';
export interface PrevRequest { ts: string; model?: string; ttlMs: number }
export type RequestClass = { kind: 'start' | 'hit' | 'small' } | { kind: 'miss'; cause: MissCause; gapMs: number; usd?: number; tokens: number };

/**
 * A request is a cold rebuild when it writes at least half the context and reads under a fifth of it.
 * The first request of a session or sub-agent is its start-up, not a miss.
 */
export function classifyRequest(prev: PrevRequest | undefined, ts: string, model: string | undefined, u: Usage, compactedSince: boolean): RequestClass {
  const ctx = contextOf(u);
  if (ctx < 1024) return { kind: 'small' };
  if (!prev) return { kind: 'start' };
  if (!(u.cacheWrite >= 0.5 * ctx && u.cacheRead < 0.2 * ctx)) return { kind: 'hit' };
  const gapMs = Date.parse(ts) - Date.parse(prev.ts);
  const cause: MissCause = compactedSince ? 'compaction' : prev.model && model && prev.model !== model ? 'model' : gapMs > prev.ttlMs ? 'idle' : 'unknown';
  return { kind: 'miss', cause, gapMs, usd: missCostUsd(model, u), tokens: u.cacheWrite };
}

export const CAUSE_TEXT: Record<MissCause, string> = {
  idle: 'idle longer than the cache lasts',
  model: 'model switched',
  compaction: 'right after a compaction',
  unknown: 'cause unknown',
};

export function missText(m: { cause: MissCause; gapMs: number; tokens: number; usd?: number; ttlMs?: number }): string {
  const k = `${Math.round(m.tokens / 1000)}k tokens`;
  const usd = m.usd !== undefined ? `, ≈$${m.usd.toFixed(2)}` : '';
  const why = m.cause === 'idle' ? `idle ${Math.round(m.gapMs / 60_000)} min, cache lasts ${(m.ttlMs ?? CACHE_5M) >= CACHE_1H ? '1 hour' : '5 min'}` : CAUSE_TEXT[m.cause];
  return `Cache rebuilt: ${k}${usd} (likely: ${why})`;
}

export interface WalkedMiss { ts: string; session: string; agent: string | null; cause: MissCause; gapMs: number; ttlMs: number; tokens: number; usd?: number }

/** Every request of the given usage and compact events (any order), classified per session and agent. */
export function walkCache(events: CrewEvent[]) {
  const sorted = [...events].filter((e) => e.kind === 'usage' || e.kind === 'compact').sort((a, b) => a.ts.localeCompare(b.ts));
  const prev = new Map<string, PrevRequest>();
  const compacted = new Set<string>();
  const misses: WalkedMiss[] = [];
  const workers = new Map<string, { session: string; agent: string | null; agentType?: string; requests: number; read: number; context: number; misses: number; usd: number; causes: Record<string, number> }>();
  for (const e of sorted) {
    const agent = e.agent?.id ?? null;
    const key = `${e.session.id}\u0000${agent ?? ''}`;
    if (e.kind === 'compact') {
      compacted.add(key);
      continue;
    }
    const u = e.usage!;
    const p = prev.get(key);
    const c = classifyRequest(p, e.ts, e.model, u, compacted.has(key));
    compacted.delete(key);
    prev.set(key, { ts: e.ts, model: e.model ?? p?.model, ttlMs: cacheTtl(u, p?.ttlMs) });
    if (c.kind === 'small') continue;
    let w = workers.get(key);
    if (!w) workers.set(key, (w = { session: e.session.id, agent, agentType: e.agent?.type, requests: 0, read: 0, context: 0, misses: 0, usd: 0, causes: {} }));
    w.requests++;
    w.read += u.cacheRead;
    w.context += contextOf(u);
    if (c.kind === 'miss') {
      w.misses++;
      w.usd += c.usd ?? 0;
      w.causes[c.cause] = (w.causes[c.cause] ?? 0) + 1;
      misses.push({ ts: e.ts, session: e.session.id, agent, cause: c.cause, gapMs: c.gapMs, ttlMs: p!.ttlMs, tokens: c.tokens, usd: c.usd });
    }
  }
  return { misses, workers: [...workers.values()] };
}

/** The Cost tab's cache panel. */
export function cacheReport(events: CrewEvent[], label: (session: string) => string) {
  const { workers } = walkCache(events);
  const causes: Record<string, number> = {};
  let usd = 0;
  let misses = 0;
  for (const w of workers) {
    usd += w.usd;
    misses += w.misses;
    for (const [k, v] of Object.entries(w.causes)) causes[k] = (causes[k] ?? 0) + v;
  }
  const rows = workers
    .filter((w) => w.requests > 0)
    .sort((a, b) => b.usd - a.usd || b.misses - a.misses)
    .slice(0, 20)
    .map((w) => ({ session: w.session, name: label(w.session), worker: w.agent ? w.agentType ?? 'sub-agent' : 'lead', agent: w.agent, requests: w.requests, hitRate: w.context ? w.read / w.context : 0, misses: w.misses, usd: w.usd, topCause: Object.entries(w.causes).sort((a, b) => b[1] - a[1])[0]?.[0] }));
  return { misses, usd, causes, rows };
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0;
};

/**
 * Tokens on the first request of each session, per project. A jump is the median of the
 * latest 3 sessions against the median of the 14 days before them, so one resumed session
 * (whose first request carries old history) does not raise a flag on its own.
 */
export function startupBaseline(first: { session: string; project?: string; ts: string; tokens: number }[]) {
  const byProject = new Map<string, typeof first>();
  for (const f of first) {
    if (!f.project) continue;
    if (!byProject.has(f.project)) byProject.set(f.project, []);
    byProject.get(f.project)!.push(f);
  }
  const out = [];
  for (const [project, list] of byProject) {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    const latest = list.slice(-3);
    const start = Date.parse(latest[0].ts);
    const before = list.slice(0, -3).filter((f) => Date.parse(f.ts) >= start - 14 * 86_400_000);
    const now = median(latest.map((f) => f.tokens));
    const was = median(before.map((f) => f.tokens));
    const jump = before.length >= 3 && was > 0 ? (now - was) / was : 0;
    out.push({ project, sessions: list.length, tokens: Math.round(now), before: Math.round(was), jumpPct: Math.round(jump * 100), flagged: jump >= 0.2, since: latest[0].ts, series: list.slice(-30).map((f) => ({ ts: f.ts, tokens: f.tokens })) });
  }
  return out.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.tokens - a.tokens);
}

/** Hook runs, times, blocks, and blocks followed by a retry of the same tool by the same agent within a minute. */
export function hookHealth(events: CrewEvent[]) {
  const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
  const hooks = new Map<string, { name: string; runs: number; ms: number[]; blocks: number; retries: number }>();
  const pendingBlocks: { name: string; tool?: string; worker: string; ts: number }[] = [];
  for (const e of sorted) {
    const worker = `${e.session.id}\u0000${e.agent?.id ?? ''}`;
    if (e.kind === 'hook' && e.hook) {
      const name = e.hook.name ?? e.hook.event ?? 'hook';
      let h = hooks.get(name);
      if (!h) hooks.set(name, (h = { name, runs: 0, ms: [], blocks: 0, retries: 0 }));
      h.runs++;
      if (typeof e.hook.ms === 'number') h.ms.push(e.hook.ms);
      if (e.hook.blocked) {
        h.blocks++;
        pendingBlocks.push({ name, tool: name.includes(':') ? name.split(':').pop() : undefined, worker, ts: Date.parse(e.ts) });
      }
    } else if (e.kind === 'tool.start' && e.tool) {
      const t = Date.parse(e.ts);
      for (let i = pendingBlocks.length - 1; i >= 0; i--) {
        const b = pendingBlocks[i];
        if (t - b.ts > 60_000) pendingBlocks.splice(i, 1);
        else if (b.worker === worker && (!b.tool || b.tool === e.tool.name)) {
          hooks.get(b.name)!.retries++;
          pendingBlocks.splice(i, 1);
        }
      }
    }
  }
  return [...hooks.values()]
    .map((h) => {
      const p95 = quantile(h.ms, 0.95);
      const blockRate = h.runs ? h.blocks / h.runs : 0;
      return { name: h.name, runs: h.runs, medianMs: Math.round(median(h.ms)), p95Ms: Math.round(p95), blocks: h.blocks, blockRate, retries: h.retries, slow: h.runs >= 5 && p95 > 1000, blocksOften: h.runs >= 5 && blockRate > 0.2 };
    })
    .sort((a, b) => Number(b.slow || b.blocksOften) - Number(a.slow || a.blocksOften) || b.runs - a.runs);
}

/** Does an existing allow rule already cover this command head? */
export function covered(head: string, rules: string[]): boolean {
  return rules.some((r) => {
    const m = r.match(/^Bash\((.*)\)$/);
    if (!m) return false;
    const body = m[1].replace(/(:\*| \*|\*)$/, '').trim();
    if (!body) return true; // Bash() or Bash(*): everything
    return head === body || head.startsWith(`${body} `);
  });
}

/**
 * Permission prompts for the same command head, at least 5 in 7 days across at least 2 sessions,
 * become one suggested narrow rule. Unsafe heads and heads an existing rule covers are dropped.
 */
export function allowSuggestions(needs: CrewEvent[], rulesFor: (project: string | undefined) => string[], min = { count: 5, sessions: 2 }) {
  const byHead = new Map<string, { head: string; count: number; sessions: Set<string>; projects: Map<string, number>; last: string }>();
  for (const e of needs) {
    const head = e.needs?.type === 'permission' ? e.tool?.cmd?.head : undefined;
    if (!head) continue;
    let g = byHead.get(head);
    if (!g) byHead.set(head, (g = { head, count: 0, sessions: new Set(), projects: new Map(), last: e.ts }));
    g.count++;
    g.sessions.add(e.session.id);
    if (e.session.project) g.projects.set(e.session.project, (g.projects.get(e.session.project) ?? 0) + 1);
    if (e.ts > g.last) g.last = e.ts;
  }
  const out = [];
  for (const g of byHead.values()) {
    if (g.count < min.count || g.sessions.size < min.sessions) continue;
    const rule = allowRuleFor(g.head);
    if (!rule) continue;
    const project = [...g.projects].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (covered(g.head, rulesFor(project))) continue;
    out.push({ head: g.head, rule, count: g.count, sessions: g.sessions.size, project, last: g.last });
  }
  return out.sort((a, b) => b.count - a.count);
}
