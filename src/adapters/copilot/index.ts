// GitHub Copilot CLI adapter. EXPERIMENTAL: built from documented hooks and
// third-party parsers, without real Copilot sessions on the build machine.
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import type { Adapter } from '../../core/adapter.ts';
import { makeTail } from '../../core/tail.ts';
import { watchSource } from '../../core/watch.ts';
import { fromCopilotHook } from './hooks.ts';
import { newCopilotContext, parseCopilotLine, RUNTIME } from './parse.ts';

export const copilotHome = () => process.env.COPILOT_HOME ?? join(homedir(), '.copilot');

interface EventsFile { path: string; sessionId: string }

/** session-state/<session id>/events.jsonl */
export function classifyEvents(root: string, path: string): EventsFile | undefined {
  if (!path.startsWith(root + sep)) return undefined;
  const parts = path.slice(root.length + 1).split(sep);
  return parts.length === 2 && parts[1] === 'events.jsonl' ? { path, sessionId: parts[0] } : undefined;
}

/** workspace.yaml next to the events (key names not confirmed): simple "key: value" lines only. */
async function workspace(dir: string): Promise<{ cwd?: string; branch?: string }> {
  const text = await readFile(join(dir, 'workspace.yaml'), 'utf8').catch(() => '');
  const get = (k: string) => text.match(new RegExp(`^${k}:\\s*["']?([^"'\\n]+)`, 'm'))?.[1].trim();
  return { cwd: get('cwd') ?? get('root') ?? get('git_root'), branch: get('branch') };
}

export const copilot: Adapter = {
  runtime: RUNTIME,
  label: 'Copilot CLI',
  experimental: true,
  capabilities: { needsInput: true, cost: false, subagents: true, hooks: true },
  present: () => existsSync(join(copilotHome(), 'session-state')),
  resumeCommand: (id) => `copilot --resume=${id}`,
  fromHook: fromCopilotHook,
  start(emit, opts) {
    const root = join(copilotHome(), 'session-state');
    return watchSource<EventsFile>({
      root,
      classify: (p) => classifyEvents(root, p),
      async open(f) {
        const ctx = newCopilotContext(f.sessionId);
        const [s, ws] = await Promise.all([stat(f.path).catch(() => undefined), workspace(dirname(f.path))]);
        if (s) ctx.lastTs = s.mtime.toISOString();
        ctx.project = ws.cwd;
        ctx.branch = ws.branch;
        // Always from the start, so the session's folder and model are known; ids drop repeats.
        return makeTail(f.path, 0, (line) => parseCopilotLine(line, ctx).events);
      },
    }, emit, opts);
  },
};
