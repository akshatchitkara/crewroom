// Phase 4 part B: where agents repeat work. Pure functions over stored events.
import type { CrewEvent } from './event.ts';
import { estimateUsd } from './prices.ts';

const READ_TOOLS = new Set(['Read', 'NotebookRead']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Tools that only look: a role that mostly uses these may not need the most capable model.
export const LOOK_TOOLS = new Set(['Read', 'NotebookRead', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'TodoWrite']);

const workerKey = (e: CrewEvent) => `${e.session.id}\u0000${e.agent?.id ?? ''}`;

/**
 * Files read and searches repeated at least `min` times in a project. A read straight after the
 * same agent edited that file is expected (checking the edit), so it does not count.
 */
export function hotFiles(toolStarts: CrewEvent[], project: string, min = 5) {
  const files = new Map<string, { file: string; reads: number; sessions: Set<string>; agents: Set<string>; last: string }>();
  const searches = new Map<string, { pattern: string; tool: string; runs: number; sessions: Set<string>; last: string }>();
  const justEdited = new Map<string, Set<string>>(); // worker -> files edited and not yet read again
  const sorted = toolStarts.filter((e) => e.kind === 'tool.start' && e.tool && e.session.project === project).sort((a, b) => a.ts.localeCompare(b.ts));
  for (const e of sorted) {
    const t = e.tool!;
    const w = workerKey(e);
    if (EDIT_TOOLS.has(t.name)) {
      if (!justEdited.has(w)) justEdited.set(w, new Set());
      for (const f of t.files ?? []) justEdited.get(w)!.add(f);
    } else if (READ_TOOLS.has(t.name)) {
      for (const f of t.files ?? []) {
        if (f === '[secret file]') continue;
        if (justEdited.get(w)?.delete(f)) continue; // the read that checks an edit
        let x = files.get(f);
        if (!x) files.set(f, (x = { file: f, reads: 0, sessions: new Set(), agents: new Set(), last: e.ts }));
        x.reads++;
        x.sessions.add(e.session.id);
        x.agents.add(w);
        x.last = e.ts;
      }
    } else if (SEARCH_TOOLS.has(t.name) && t.summary) {
      const key = `${t.name}\u0000${t.summary}`;
      let x = searches.get(key);
      if (!x) searches.set(key, (x = { pattern: t.summary, tool: t.name, runs: 0, sessions: new Set(), last: e.ts }));
      x.runs++;
      x.sessions.add(e.session.id);
      x.last = e.ts;
    }
  }
  return {
    files: [...files.values()].filter((x) => x.reads >= min).sort((a, b) => b.reads - a.reads).slice(0, 25).map((x) => ({ file: x.file, reads: x.reads, sessions: x.sessions.size, agents: x.agents.size, last: x.last })),
    searches: [...searches.values()].filter((x) => x.runs >= min).sort((a, b) => b.runs - a.runs).slice(0, 15).map((x) => ({ pattern: x.pattern, tool: x.tool, runs: x.runs, sessions: x.sessions.size, last: x.last })),
  };
}

/** Pairs of sub-agents in one session that read or searched the same things: at least `min` shared, or half of the smaller set. */
export function subagentOverlap(toolStarts: CrewEvent[], min = 5) {
  const seen = new Map<string, { id: string; type: string; items: Set<string>; first: string }>();
  for (const e of toolStarts) {
    if (e.kind !== 'tool.start' || !e.agent || !e.tool) continue;
    const t = e.tool;
    const items = READ_TOOLS.has(t.name) ? (t.files ?? []).filter((f) => f !== '[secret file]') : SEARCH_TOOLS.has(t.name) && t.summary ? [`${t.name}: ${t.summary}`] : [];
    if (!items.length) continue;
    let a = seen.get(e.agent.id);
    if (!a) seen.set(e.agent.id, (a = { id: e.agent.id, type: e.agent.type ?? 'sub-agent', items: new Set(), first: e.ts }));
    if (e.ts < a.first) a.first = e.ts;
    for (const i of items) a.items.add(i);
  }
  // Number agents of the same role in start order: Explore #1, Explore #2.
  const agents = [...seen.values()].sort((a, b) => a.first.localeCompare(b.first));
  const count = new Map<string, number>();
  const name = new Map<string, string>();
  for (const a of agents) {
    const n = (count.get(a.type) ?? 0) + 1;
    count.set(a.type, n);
    name.set(a.id, `${a.type} #${n}`);
  }
  const pairs = [];
  for (let i = 0; i < agents.length; i++) {
    for (let j = i + 1; j < agents.length; j++) {
      const [a, b] = [agents[i], agents[j]];
      const shared = [...a.items].filter((x) => b.items.has(x));
      const smaller = Math.min(a.items.size, b.items.size);
      if (shared.length >= min || (shared.length >= 2 && shared.length * 2 >= smaller)) pairs.push({ a: name.get(a.id)!, b: name.get(b.id)!, aId: a.id, bId: b.id, shared: shared.length, examples: shared.slice(0, 5) });
    }
  }
  return pairs.sort((x, y) => y.shared - x.shared);
}

/** Per sub-agent role: models used, tokens, spend, and how much of its work only looked. */
export function roleModels(events: CrewEvent[], cheaper = 'claude-sonnet-5-5') {
  const roles = new Map<string, { role: string; models: Map<string, number>; tokens: number; usd: number; cheaperUsd: number; priced: boolean; tools: number; looks: number }>();
  const get = (role: string) => {
    let r = roles.get(role);
    if (!r) roles.set(role, (r = { role, models: new Map(), tokens: 0, usd: 0, cheaperUsd: 0, priced: true, tools: 0, looks: 0 }));
    return r;
  };
  for (const e of events) {
    if (!e.agent?.type) continue;
    const r = get(e.agent.type);
    if (e.kind === 'usage' && e.usage) {
      const u = e.usage;
      r.tokens += u.in + u.out + u.cacheRead + u.cacheWrite;
      const usd = estimateUsd(e.model, u);
      if (usd === undefined) r.priced = false;
      else {
        r.usd += usd;
        r.cheaperUsd += estimateUsd(cheaper, u) ?? usd;
      }
      if (e.model) r.models.set(e.model, (r.models.get(e.model) ?? 0) + 1);
    } else if (e.kind === 'tool.start' && e.tool) {
      r.tools++;
      if (LOOK_TOOLS.has(e.tool.name)) r.looks++;
    }
  }
  return [...roles.values()]
    .filter((r) => r.tokens > 0)
    .map((r) => {
      const model = [...r.models].sort((a, b) => b[1] - a[1])[0]?.[0];
      const lookShare = r.tools ? r.looks / r.tools : 0;
      const big = /opus|fable|mythos/.test(model ?? '');
      return { role: r.role, model, tokens: r.tokens, usd: r.priced ? r.usd : undefined, cheaperModel: cheaper, cheaperUsd: r.priced ? r.cheaperUsd : undefined, tools: r.tools, lookShare, suggest: big && r.tools >= 10 && lookShare >= 0.8 && r.priced };
    })
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
}

/**
 * For each of your prompts in a session: the turns (requests), tokens, dollars and files edited
 * until the next prompt, the last test result, and whether your next prompt came within 2 minutes
 * of the work ending (a quick correction).
 */
export function promptOutcomes(events: CrewEvent[]) {
  const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
  const out: { ts: string; text: string; turns: number; tokens: number; usd?: number; files: number; tests?: { passed: number; failed: number }; endTs: string; corrected: boolean }[] = [];
  let cur: (typeof out)[number] & { fileSet: Set<string>; priced: boolean } | undefined;
  const close = (nextPromptTs?: string) => {
    if (!cur) return;
    cur.corrected = !!nextPromptTs && Date.parse(nextPromptTs) - Date.parse(cur.endTs) <= 2 * 60_000;
    const { fileSet, priced, ...row } = cur;
    out.push({ ...row, files: fileSet.size, usd: priced ? row.usd : undefined });
  };
  for (const e of sorted) {
    if (e.kind === 'prompt' && !e.agent) {
      close(e.ts);
      cur = { ts: e.ts, text: (e.text ?? '').replace(/\s+/g, ' ').slice(0, 140), turns: 0, tokens: 0, usd: 0, files: 0, endTs: e.ts, corrected: false, fileSet: new Set(), priced: true };
      continue;
    }
    if (!cur) continue;
    if (e.kind === 'usage' && e.usage) {
      cur.turns++;
      cur.tokens += e.usage.in + e.usage.out + e.usage.cacheRead + e.usage.cacheWrite;
      const usd = estimateUsd(e.model, e.usage);
      if (usd === undefined) cur.priced = false;
      else cur.usd! += usd;
    } else if (e.kind === 'tool.start' && e.tool && EDIT_TOOLS.has(e.tool.name)) for (const f of e.tool.files ?? []) cur.fileSet.add(f);
    else if (e.kind === 'tool.end' && e.tests) cur.tests = e.tests;
    if (e.kind === 'usage' || e.kind === 'tool.start' || e.kind === 'tool.end') cur.endTs = e.ts;
  }
  close();
  return out.reverse(); // newest first, like the Timeline
}
