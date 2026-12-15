// Folds events into the board's view of sessions and agents. Duplicate events
// are dropped earlier, by the store, so apply() sees each event once.
import type { CrewEvent } from './event.ts';

export type Status = 'working' | 'waiting' | 'idle' | 'ended';

export interface Worker {
  id: string;
  type?: string;
  description?: string;
  lastTool?: { name: string; summary?: string; files?: string[] };
  openTools: number;
  lastTs: string;
  stoppedTs?: string;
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
}

export const WORKING_MS = 20_000;
export const OPEN_TOOL_MS = 10 * 60_000;

export class State {
  sessions = new Map<string, SessionView>();

  apply(e: CrewEvent): void {
    const s = this.session(e);
    const w = e.agent ? this.agent(s, e) : s.lead;
    s.project ??= e.session.project;
    if (e.session.branch) s.branch = e.session.branch;
    if (e.model && !e.agent) s.model = e.model;
    const activity = e.kind !== 'agent.stop' && e.kind !== 'cost' && e.kind !== 'title' && e.kind !== 'session.end';
    if (activity) {
      if (e.ts > s.lastTs) s.lastTs = e.ts;
      if (e.ts > w.lastTs) w.lastTs = e.ts;
      // Activity after a stop means the agent (or session) was resumed.
      if (w.stoppedTs && e.ts > w.stoppedTs) w.stoppedTs = undefined;
      if (s.endedTs && e.ts > s.endedTs) s.endedTs = undefined;
    }

    switch (e.kind) {
      case 'tool.start':
        w.openTools++;
        if (e.tool) w.lastTool = { name: e.tool.name, summary: e.tool.summary, files: e.tool.files };
        this.clearNeeds(s, e);
        break;
      case 'tool.end':
        w.openTools = Math.max(0, w.openTools - 1);
        if (e.tests) s.tests = { ...e.tests, ts: e.ts };
        this.clearNeeds(s, e);
        break;
      case 'prompt':
        this.clearNeeds(s, e);
        break;
      case 'needs_input':
        if (e.needs && (!s.needs || e.ts >= s.needs.ts)) s.needs = { ...e.needs, ts: e.ts };
        break;
      case 'usage':
        if (e.usage) for (const k of ['in', 'out', 'cacheRead', 'cacheWrite'] as const) s.tokens[k] += e.usage[k];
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
        return { ...s, status, leadStatus: lead, agents };
      });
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
