// Local SQLite store (Node's built-in node:sqlite). Holds events, and how far
// each transcript has been read, so a restart picks up where it stopped.
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CrewEvent } from './event.ts';
import type { ActionRow } from '../runs.ts';

export const RETENTION_DAYS = 90;

// Oldest first (ts, then insert order). Sorting here is about twice as fast as ORDER BY on large reads,
// which made SQLite copy every row's JSON into a temporary sort table.
function byTime(rows: unknown[]): CrewEvent[] {
  const list = rows as { r: number; ts: string; json: string }[];
  list.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.r - b.r));
  return list.map((x) => JSON.parse(x.json));
}

export class Store {
  private db: DatabaseSync;
  private insertStmt;
  private offsetGet;
  private offsetSet;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fresh = !existsSync(path);
      this.db = new DatabaseSync(path);
      if (fresh) chmodSync(path, 0o600);
    } else {
      this.db = new DatabaseSync(path);
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        runtime TEXT NOT NULL,
        session TEXT NOT NULL,
        agent TEXT,
        kind TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE INDEX IF NOT EXISTS events_session ON events (session, ts);
      CREATE INDEX IF NOT EXISTS events_kind ON events (kind, ts);
      CREATE TABLE IF NOT EXISTS actions (
        ts TEXT NOT NULL,
        action TEXT NOT NULL,
        run TEXT, session TEXT, folder TEXT, tool TEXT, detail TEXT, mode TEXT, model TEXT,
        result TEXT, cost_usd REAL, prompt_len INTEGER, prompt_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS actions_ts ON actions (ts);
      CREATE TABLE IF NOT EXISTS file_offsets (
        path TEXT PRIMARY KEY,
        offset INTEGER NOT NULL,
        updated TEXT NOT NULL
      );
    `);
    this.insertStmt = this.db.prepare('INSERT OR IGNORE INTO events (id, ts, runtime, session, agent, kind, json) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.offsetGet = this.db.prepare('SELECT offset FROM file_offsets WHERE path = ?');
    this.offsetSet = this.db.prepare('INSERT INTO file_offsets (path, offset, updated) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, updated = excluded.updated');
  }

  /** False when the event was already stored. */
  insert(e: CrewEvent): boolean {
    return Number(this.insertStmt.run(e.id, e.ts, e.runtime, e.session.id, e.agent?.id ?? null, e.kind, JSON.stringify(e)).changes) > 0;
  }

  transaction(fn: () => void) {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  since(ts: string): CrewEvent[] {
    return byTime(this.db.prepare('SELECT rowid AS r, ts, json FROM events WHERE ts >= ?').all(ts));
  }

  /** Newest first. agent: undefined = all, null = the lead only, string = one sub-agent. */
  timeline(session: string, agent: string | null | undefined, limit = 300): CrewEvent[] {
    const rows =
      agent === undefined
        ? this.db.prepare("SELECT json FROM events WHERE session = ? AND kind != 'usage' ORDER BY ts DESC, rowid DESC LIMIT ?").all(session, limit)
        : agent === null
          ? this.db.prepare("SELECT json FROM events WHERE session = ? AND agent IS NULL AND kind != 'usage' ORDER BY ts DESC, rowid DESC LIMIT ?").all(session, limit)
          : this.db.prepare("SELECT json FROM events WHERE session = ? AND agent = ? AND kind != 'usage' ORDER BY ts DESC, rowid DESC LIMIT ?").all(session, agent, limit);
    return (rows as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  /** Usage and cost events, for the cost view. */
  costEvents(sinceTs: string): CrewEvent[] {
    return byTime(this.db.prepare("SELECT rowid AS r, ts, json FROM events WHERE kind IN ('usage', 'cost') AND ts >= ?").all(sinceTs));
  }

  /** The latest cost-state per session, whenever it was written. */
  latestCosts(sessions: string[]): CrewEvent[] {
    if (!sessions.length) return [];
    const out: CrewEvent[] = [];
    const stmt = this.db.prepare("SELECT json FROM events WHERE session = ? AND kind = 'cost' ORDER BY ts DESC, rowid DESC LIMIT 1");
    for (const s of sessions) {
      const r = stmt.get(s) as { json: string } | undefined;
      if (r) out.push(JSON.parse(r.json));
    }
    return out;
  }

  /** Every usage event of the given sessions, to calibrate estimates against cost-state. */
  usageOf(sessions: string[]): CrewEvent[] {
    if (!sessions.length) return [];
    const stmt = this.db.prepare("SELECT json FROM events WHERE session = ? AND kind = 'usage'");
    return sessions.flatMap((s) => (stmt.all(s) as { json: string }[]).map((r) => JSON.parse(r.json)));
  }

  /** Events of the given kinds since ts, oldest first. */
  kindsSince(kinds: string[], sinceTs: string): CrewEvent[] {
    const marks = kinds.map(() => '?').join(', ');
    return byTime(this.db.prepare(`SELECT rowid AS r, ts, json FROM events WHERE kind IN (${marks}) AND ts >= ?`).all(...kinds, sinceTs));
  }

  /** One session's events of the given kinds, oldest first. */
  sessionKinds(session: string, kinds: string[]): CrewEvent[] {
    const marks = kinds.map(() => '?').join(', ');
    return (this.db.prepare(`SELECT json FROM events WHERE session = ? AND kind IN (${marks}) ORDER BY ts, rowid`).all(session, ...kinds) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  /** The first request of each session's lead since ts: its size is the session's start-up context. */
  firstUsages(sinceTs: string): CrewEvent[] {
    // One pass over the lead's usage rows (a correlated sub-query here took minutes on a large store).
    return (this.db.prepare(`SELECT json FROM (
        SELECT json, ts, ROW_NUMBER() OVER (PARTITION BY session ORDER BY ts, rowid) AS n
        FROM events WHERE kind = 'usage' AND agent IS NULL
      ) WHERE n = 1 AND ts >= ? ORDER BY ts`).all(sinceTs) as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  /** Phase 6: what was used since ts, one row per session and thing (skills, MCP tools, typed slash commands, sub-agent roles). */
  usedSince(sinceTs: string): { session: string; project: string | null; kind: string; tool: string | null; summary: string | null; agent: string | null; text: string | null; last: string }[] {
    const things = this.db.prepare(`SELECT session, json_extract(json, '$.session.project') AS project, kind,
        json_extract(json, '$.tool.name') AS tool, json_extract(json, '$.tool.summary') AS summary, NULL AS agent,
        CASE WHEN kind = 'prompt' THEN substr(json_extract(json, '$.text'), 1, 100) END AS text, MAX(ts) AS last
      FROM events
      WHERE kind IN ('tool.start', 'prompt') AND ts >= ? AND (
        (kind = 'tool.start' AND (json_extract(json, '$.tool.name') = 'Skill' OR substr(json_extract(json, '$.tool.name'), 1, 5) = 'mcp__'))
        OR (kind = 'prompt' AND substr(json_extract(json, '$.text'), 1, 1) = '/'))
      GROUP BY session, project, kind, tool, summary, text`).all(sinceTs);
    const roles = this.db.prepare(`SELECT session, json_extract(json, '$.session.project') AS project, 'agent' AS kind, NULL AS tool, NULL AS summary,
        json_extract(json, '$.agent.type') AS agent, NULL AS text, MAX(ts) AS last
      FROM events WHERE kind = 'tool.start' AND ts >= ? AND agent IS NOT NULL
      GROUP BY session, project, agent`).all(sinceTs);
    return [...things, ...roles] as any;
  }

  /** Phase 6: tokens per session and model since ts (summed here, priced by the caller), with the lead's project. */
  spendSince(sinceTs: string): { session: string; project: string | null; model: string | null; first: string; in: number; out: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }[] {
    return this.db.prepare(`SELECT session, MAX(CASE WHEN agent IS NULL THEN json_extract(json, '$.session.project') END) AS project,
        json_extract(json, '$.model') AS model, MIN(ts) AS first,
        COALESCE(SUM(json_extract(json, '$.usage.in')), 0) AS "in", COALESCE(SUM(json_extract(json, '$.usage.out')), 0) AS out,
        COALESCE(SUM(json_extract(json, '$.usage.cacheRead')), 0) AS cacheRead, COALESCE(SUM(json_extract(json, '$.usage.cacheWrite')), 0) AS cacheWrite,
        COALESCE(SUM(json_extract(json, '$.usage.cacheWrite1h')), 0) AS cacheWrite1h
      FROM events WHERE kind = 'usage' AND ts >= ? GROUP BY session, model`).all(sinceTs) as any;
  }

  /** The audit log of what crewroom itself did (phase 5). Append-only from the app. */
  addAction(a: ActionRow) {
    this.db.prepare('INSERT INTO actions (ts, action, run, session, folder, tool, detail, mode, model, result, cost_usd, prompt_len, prompt_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.ts ?? new Date().toISOString(), a.action, a.run ?? null, a.session ?? null, a.folder ?? null, a.tool ?? null, a.detail ?? null, a.mode ?? null, a.model ?? null, a.result ?? null, a.costUsd ?? null, a.promptLen ?? null, a.promptHash ?? null);
  }

  /** Newest first. */
  actions(sinceTs: string, limit = 500): ActionRow[] {
    return (this.db.prepare('SELECT * FROM actions WHERE ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?').all(sinceTs, limit) as Record<string, any>[]).map((r) => ({
      ts: r.ts, action: r.action, run: r.run ?? undefined, session: r.session ?? undefined, folder: r.folder ?? undefined, tool: r.tool ?? undefined, detail: r.detail ?? undefined,
      mode: r.mode ?? undefined, model: r.model ?? undefined, result: r.result ?? undefined, costUsd: r.cost_usd ?? undefined, promptLen: r.prompt_len ?? undefined, promptHash: r.prompt_hash ?? undefined,
    }));
  }

  /** What runs crewroom started have cost since ts (estimate, from their result lines). */
  runSpendSince(sinceTs: string): number {
    return Number((this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM actions WHERE action = 'run.exit' AND ts >= ?").get(sinceTs) as { s: number }).s);
  }

  /** Project folders seen in the owner's own prompts, newest first. */
  knownFolders(): string[] {
    return (this.db.prepare("SELECT json_extract(json, '$.session.project') AS p, MAX(ts) AS t FROM events WHERE kind = 'prompt' GROUP BY p HAVING p IS NOT NULL ORDER BY t DESC LIMIT 200").all() as { p: string }[]).map((r) => r.p);
  }

  getOffset(path: string): number | undefined {
    const r = this.offsetGet.get(path) as { offset: number } | undefined;
    return r?.offset;
  }

  setOffset(path: string, offset: number) {
    this.offsetSet.run(path, offset, new Date().toISOString());
  }

  prune(days = RETENTION_DAYS): number {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    // The audit log is kept a year: it is the record of what crewroom did.
    this.db.prepare('DELETE FROM actions WHERE ts < ?').run(new Date(Date.now() - 365 * 86_400_000).toISOString());
    return Number(this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff).changes);
  }

  close() {
    this.db.close();
  }
}
