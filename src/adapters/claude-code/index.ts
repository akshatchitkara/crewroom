import type { Adapter } from '../../core/adapter.ts';
import { type CrewEvent, eventId } from '../../core/event.ts';
import { watchSource } from '../../core/watch.ts';
import { agentInfo, classify, projectsRoot, type TranscriptFile, transcriptForMeta } from './files.ts';
import { fromHook } from './hooks.ts';
import { RUNTIME } from './parse.ts';
import { newTail } from './tail.ts';

/** A sub-agent whose meta file says finished: it leaves its desk. Same id as the SubagentStop hook. */
async function finishedEvent(f: TranscriptFile): Promise<CrewEvent[]> {
  if (!f.agentId) return [];
  const info = await agentInfo(f);
  if (!info.finished) return [];
  return [{
    v: 1,
    id: eventId(RUNTIME, f.sessionId, f.agentId, 'finished', 'agent.stop'),
    ts: info.mtime ?? new Date().toISOString(),
    runtime: RUNTIME,
    source: 'transcript',
    kind: 'agent.stop',
    session: { id: f.sessionId },
    agent: info.agent,
  }];
}

export const claudeCode: Adapter = {
  runtime: RUNTIME,
  label: 'Claude Code',
  experimental: false,
  capabilities: { needsInput: true, cost: true, subagents: true, hooks: true },
  present: () => true, // the default runtime: always watched
  resumeCommand: (id) => `claude --resume ${id}`,
  fromHook,
  start(emit, opts) {
    const root = projectsRoot();
    return watchSource<TranscriptFile>({
      root,
      classify: (p) => classify(root, p),
      open: newTail,
      after: finishedEvent,
      other: async (p) => {
        if (!p.endsWith('.meta.json')) return [];
        const f = transcriptForMeta(root, p);
        return f ? finishedEvent(f) : [];
      },
    }, emit, opts);
  },
};
