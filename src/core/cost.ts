// API-equivalent spend by project, model and agent for a time window.
//
// Each usage record is priced from the price table, then scaled per session and
// model so the session adds up to what Claude Code itself reports (cost-state).
// Spend Claude Code reports for a model with no usage in the transcripts (small
// internal calls) is booked to the session lead at its last cost report. Sessions
// with no cost-state yet are pure estimates and flagged as such.
import type { CrewEvent } from './event.ts';
import { estimateUsd } from './prices.ts';

export interface CostRow {
  key: string;
  usd: number;
  estimated: boolean;
}

export interface CostReport {
  since: string | null;
  totalUsd: number;
  estimated: boolean;
  unpricedModels: string[];
  byProject: CostRow[];
  byModel: CostRow[];
  byAgent: CostRow[];
}

export interface CostInputs {
  since: string | null;
  /** Usage events inside the window. */
  usage: CrewEvent[];
  /** Latest cost event per session touched by the window. */
  latestCost: CrewEvent[];
  /** All usage of those sessions, any time, for calibration. */
  sessionUsage: CrewEvent[];
  /** Project path and agent roles per session, from state. */
  project: (session: string) => string | undefined;
}

export function costReport(inp: CostInputs): CostReport {
  const est = new Map<string, number>(); // session|model -> estimated USD over the whole session
  for (const e of inp.sessionUsage) {
    const usd = e.usage ? estimateUsd(e.model, e.usage) : undefined;
    if (usd === undefined) continue;
    const k = `${e.session.id}|${e.model}`;
    est.set(k, (est.get(k) ?? 0) + usd);
  }
  const reported = new Map(inp.latestCost.map((c) => [c.session.id, c]));

  // A sub-agent working in a sub-folder still belongs to its session's project.
  const leadProject = new Map<string, string>();
  for (const e of inp.sessionUsage) if (!e.agent && e.session.project && !leadProject.has(e.session.id)) leadProject.set(e.session.id, e.session.project);
  const projectOf = (session: string, own?: string) => inp.project(session) ?? leadProject.get(session) ?? own;

  const rows = { project: new Map<string, CostRow>(), model: new Map<string, CostRow>(), agent: new Map<string, CostRow>() };
  const unpriced = new Set<string>();
  let total = 0;
  let anyEstimated = false;
  const add = (session: string, project: string | undefined, agent: string, model: string, usd: number, estimated: boolean) => {
    total += usd;
    anyEstimated ||= estimated;
    for (const [map, key] of [
      [rows.project, project ?? 'unknown project'],
      [rows.model, model],
      [rows.agent, agent],
    ] as const) {
      const r = map.get(key) ?? { key, usd: 0, estimated: false };
      r.usd += usd;
      r.estimated ||= estimated;
      map.set(key, r);
    }
  };

  for (const e of inp.usage) {
    if (!e.usage) continue;
    const tokens = e.usage.in + e.usage.out + e.usage.cacheRead + e.usage.cacheWrite;
    if (!e.model && tokens === 0) continue; // Claude Code's synthetic messages: no model, no tokens
    const model = e.model ?? 'unknown model';
    const usd = estimateUsd(e.model, e.usage);
    if (usd === undefined) {
      unpriced.add(model);
      continue;
    }
    const c = reported.get(e.session.id);
    const reportedUsd = c?.costByModel?.[model];
    const estUsd = est.get(`${e.session.id}|${model}`) ?? 0;
    const factor = reportedUsd !== undefined && estUsd > 0 ? reportedUsd / estUsd : 1;
    add(e.session.id, projectOf(e.session.id, e.session.project), agentKey(e), model, usd * factor, reportedUsd === undefined);
  }

  // Reported spend with no usage behind it in the transcripts.
  for (const c of inp.latestCost) {
    if (inp.since && c.ts < inp.since) continue;
    for (const [model, usd] of Object.entries(c.costByModel ?? {})) {
      if ((est.get(`${c.session.id}|${model}`) ?? 0) > 0 || usd <= 0) continue;
      add(c.session.id, projectOf(c.session.id, c.session.project), 'lead', model, usd, false);
    }
  }

  const sorted = (m: Map<string, CostRow>) => [...m.values()].sort((a, b) => b.usd - a.usd);
  return {
    since: inp.since,
    totalUsd: total,
    estimated: anyEstimated,
    unpricedModels: [...unpriced],
    byProject: sorted(rows.project),
    byModel: sorted(rows.model),
    byAgent: sorted(rows.agent),
  };
}

/** Agents are grouped by role ("engineer", "tester"); the lead is "lead". */
function agentKey(e: CrewEvent): string {
  if (!e.agent) return 'lead';
  return e.agent.type ?? 'sub-agent';
}
