// OpenAI Codex CLI adapter. EXPERIMENTAL: built from the open-source Codex code,
// without real Codex sessions on the build machine to check against.
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import type { Adapter } from '../../core/adapter.ts';
import { makeTail } from '../../core/tail.ts';
import { watchSource } from '../../core/watch.ts';
import { fromCodexHook } from './hooks.ts';
import { newCodexContext, parseCodexLine, RUNTIME } from './parse.ts';

export const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex');
export const codexSessions = () => join(codexHome(), 'sessions');

interface RolloutFile { path: string; fallbackId: string }

/** sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl */
export function classifyRollout(root: string, path: string): RolloutFile | undefined {
  if (!path.startsWith(root + sep) || !path.endsWith('.jsonl')) return undefined;
  const name = basename(path, '.jsonl');
  if (!name.startsWith('rollout-')) return undefined;
  const uuid = name.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0];
  return { path, fallbackId: uuid ?? name };
}

export const codex: Adapter = {
  runtime: RUNTIME,
  label: 'Codex CLI',
  experimental: true,
  capabilities: { needsInput: true, cost: false, subagents: true, hooks: true },
  present: () => existsSync(codexHome()),
  resumeCommand: (id) => `codex resume ${id}`,
  fromHook: fromCodexHook,
  start(emit, opts) {
    const root = codexSessions();
    return watchSource<RolloutFile>({
      root,
      classify: (p) => classifyRollout(root, p),
      async open(f, startAt) {
        const ctx = newCodexContext(f.fallbackId);
        const s = await stat(f.path).catch(() => undefined);
        if (s) ctx.lastTs = s.mtime.toISOString();
        // Resuming mid-file would lose session_meta (session id, folder): re-read from the start.
        // Event ids are stable, so lines already stored are dropped as duplicates.
        void startAt;
        return makeTail(f.path, 0, (line) => parseCodexLine(line, ctx).events);
      },
    }, emit, opts);
  },
};
