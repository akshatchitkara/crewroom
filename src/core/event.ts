// The one event shape every adapter produces. Views only ever see this.
import { createHash } from 'node:crypto';

export type Kind =
  | 'prompt'
  | 'tool.start'
  | 'tool.end'
  | 'agent.start'
  | 'agent.stop'
  | 'needs_input'
  | 'usage'
  | 'cost'
  | 'title'
  | 'hook'
  | 'compact'
  | 'session.end';

export interface Capabilities {
  needsInput: boolean;
  cost: boolean;
  subagents: boolean;
  hooks: boolean;
}

export interface CrewEvent {
  v: 1;
  id: string;
  ts: string;
  runtime: string;
  source: 'transcript' | 'hook';
  kind: Kind;
  session: { id: string; project?: string; branch?: string; entry?: string };
  agent?: { id: string; type?: string; description?: string } | null;
  model?: string;
  tool?: { name: string; useId?: string; summary?: string; files?: string[]; ok?: boolean; cmd?: { head: string; hash: string } };
  tests?: { passed: number; failed: number };
  usage?: { in: number; out: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
  costUsd?: number;
  /** From Claude Code's cost-state: USD per model for the whole session so far. */
  costByModel?: Record<string, number>;
  needs?: { type: 'permission' | 'question' | 'idle'; text?: string };
  text?: string;
  /** A context compaction: tokens before and after (metadata only, never the summary). */
  compact?: { trigger?: string; pre: number; post: number; ms?: number };
  hook?: { event?: string; name?: string; exitCode?: number; ms?: number; blocked?: boolean };
}

export function eventId(...parts: (string | number | undefined)[]): string {
  return createHash('sha1').update(parts.map((p) => String(p ?? '')).join('\u0000')).digest('hex').slice(0, 20);
}
