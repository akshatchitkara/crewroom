// Watch a folder of append-only JSONL session files: backfill recent ones, follow
// changes live, resume from saved offsets, and import everything on request.
// Each adapter supplies only which files count and how to parse a line.
import { watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Running, StartOptions } from './adapter.ts';
import type { CrewEvent } from './event.ts';
import { committed, readNew, type Tail } from './tail.ts';

export interface Source<F extends { path: string }> {
  root: string;
  /** The session file this path is, or undefined if it is not one. */
  classify(path: string): F | undefined;
  /** A tail for this file starting at a byte offset, with its own parser state. */
  open(f: F, startAt: number): Promise<Tail>;
  /** Extra events after a file was read (for example a sub-agent's finished flag). */
  after?(f: F): Promise<CrewEvent[]>;
  /** A changed file that is not a session file itself (for example a meta file). */
  other?(path: string): Promise<CrewEvent[]>;
}

export async function listFiles<F extends { path: string }>(root: string, classify: (p: string) => F | undefined, changedSinceMs = 0): Promise<F[]> {
  let entries: string[];
  try {
    entries = await readdir(root, { recursive: true });
  } catch {
    return [];
  }
  const out: F[] = [];
  for (const rel of entries) {
    const f = classify(join(root, rel));
    if (!f) continue;
    if (changedSinceMs > 0) {
      const s = await stat(f.path).catch(() => undefined);
      if (!s || s.mtimeMs < changedSinceMs) continue;
    }
    out.push(f);
  }
  return out;
}

export async function watchSource<F extends { path: string }>(src: Source<F>, emit: (e: CrewEvent) => void, opts: StartOptions): Promise<Running> {
  const tails = new Map<string, Tail>();
  const dirty = new Set<Tail>();
  const emitAll = (events: CrewEvent[]) => events.forEach(emit);

  const follow = async (f: F) => {
    let t = tails.get(f.path);
    if (!t) {
      t = await src.open(f, opts.offsets.get(f.path) ?? 0);
      tails.set(f.path, t);
    }
    const before = committed(t);
    // Each read is stored as one batch: one database transaction instead of one per event.
    const batch: CrewEvent[] = [];
    await readNew(t, (e) => batch.push(e));
    if (opts.emitMany) opts.emitMany(batch);
    else emitAll(batch);
    if (committed(t) !== before) dirty.add(t);
    if (src.after) emitAll(await src.after(f));
  };
  const flush = () => {
    for (const t of dirty) opts.offsets.set(t.path, committed(t));
    dirty.clear();
  };

  const recent = await listFiles(src.root, (p) => src.classify(p), Date.now() - opts.backfillMs);
  let read = 0;
  opts.progress?.(0, recent.length);
  for (const f of recent) {
    await follow(f);
    opts.progress?.(++read, recent.length);
  }
  flush();

  // fs.watch is recursive on macOS, Windows and Linux (Node 20+). A slow rescan
  // catches anything a watcher misses (network drives, editors replacing files).
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(src.root, { recursive: true }, (_ev, rel) => {
      if (!rel) return;
      const path = join(src.root, rel.toString());
      const f = src.classify(path);
      if (f) void follow(f);
      else if (src.other) void src.other(path).then(emitAll, () => {});
    });
  } catch {
    // The folder does not exist yet: the rescan picks it up once the tool creates it.
  }
  const rescan = setInterval(async () => {
    for (const f of await listFiles(src.root, (p) => src.classify(p), Date.now() - 60_000)) void follow(f);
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
      const all = await listFiles(src.root, (p) => src.classify(p));
      let done = 0;
      onProgress(0, all.length);
      for (const f of all) {
        await follow(f);
        onProgress(++done, all.length);
        if (done % 50 === 0) flush();
      }
      flush();
    },
  };
}
