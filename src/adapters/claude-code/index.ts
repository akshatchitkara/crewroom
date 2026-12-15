import { watch } from 'node:fs';
import { join } from 'node:path';
import type { Adapter } from '../../core/adapter.ts';
import { type CrewEvent, eventId } from '../../core/event.ts';
import { agentInfo, classify, listTranscripts, projectsRoot, type TranscriptFile, transcriptForMeta } from './files.ts';
import { fromHook } from './hooks.ts';
import { RUNTIME } from './parse.ts';
import { committed, newTail, readNew, type Tail } from './tail.ts';

/** A sub-agent whose meta file says finished: it leaves its desk. Same id as the SubagentStop hook. */
async function finishedEvent(f: TranscriptFile): Promise<CrewEvent | undefined> {
  if (!f.agentId) return undefined;
  const info = await agentInfo(f);
  if (!info.finished) return undefined;
  return {
    v: 1,
    id: eventId(RUNTIME, f.sessionId, f.agentId, 'finished', 'agent.stop'),
    ts: info.mtime ?? new Date().toISOString(),
    runtime: RUNTIME,
    source: 'transcript',
    kind: 'agent.stop',
    session: { id: f.sessionId },
    agent: info.agent,
  };
}

export const claudeCode: Adapter = {
  runtime: RUNTIME,
  capabilities: { needsInput: true, cost: true, subagents: true, hooks: true },
  fromHook,
  async start(emit, opts) {
    const root = projectsRoot();
    const tails = new Map<string, Tail>();
    const dirty = new Set<Tail>();

    const follow = async (path: string) => {
      let t = tails.get(path);
      if (!t) {
        const f = classify(root, path);
        if (!f) return;
        t = await newTail(f, opts.offsets.get(path) ?? 0);
        tails.set(path, t);
      }
      const before = committed(t);
      await readNew(t, emit);
      if (committed(t) !== before) dirty.add(t);
    };
    const checkMeta = async (f: TranscriptFile) => {
      const e = await finishedEvent(f);
      if (e) emit(e);
    };
    const flush = () => {
      for (const t of dirty) opts.offsets.set(t.file.path, committed(t));
      dirty.clear();
    };

    for (const f of await listTranscripts(root, Date.now() - opts.backfillMs)) {
      await follow(f.path);
      await checkMeta(f);
    }
    flush();

    // fs.watch is recursive on macOS, Windows and Linux (Node 20+). A slow rescan
    // catches anything a watcher misses (network drives, editors replacing files).
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(root, { recursive: true }, (_ev, rel) => {
        if (!rel) return;
        const path = join(root, rel.toString());
        if (path.endsWith('.jsonl')) void follow(path);
        else if (path.endsWith('.meta.json')) {
          const f = transcriptForMeta(root, path);
          if (f) void checkMeta(f);
        }
      });
    } catch {
      // No projects folder yet: the rescan below picks it up once Claude Code creates it.
    }
    const rescan = setInterval(async () => {
      for (const f of await listTranscripts(root, Date.now() - 60_000)) {
        void follow(f.path);
        if (f.agentId) void checkMeta(f);
      }
    }, 5_000);
    const flusher = setInterval(flush, 2_000);

    return {
      stop() {
        watcher?.close();
        clearInterval(rescan);
        clearInterval(flusher);
        flush();
      },
      async importAll(onProgress) {
        const all = await listTranscripts(root);
        let done = 0;
        onProgress(0, all.length);
        for (const f of all) {
          await follow(f.path);
          await checkMeta(f);
          onProgress(++done, all.length);
          if (done % 50 === 0) flush();
        }
        flush();
      },
    };
  },
};
