// Follow transcript files as Claude Code appends to them.
// Leftover bytes after the last newline are kept as raw bytes: a newline byte never
// occurs inside a multi-byte UTF-8 character, so splitting on it is always safe,
// and `committed` (offset minus leftovers) is a resume point on a line boundary.
import { open, stat } from 'node:fs/promises';
import type { CrewEvent } from '../../core/event.ts';
import { type FileContext, newContext, parseLine } from './parse.ts';
import { agentInfo, type TranscriptFile } from './files.ts';

export interface Tail {
  file: TranscriptFile;
  ctx: FileContext;
  offset: number;
  rest: Buffer;
  busy: boolean;
  again: boolean;
}

export async function newTail(file: TranscriptFile, startAt = 0): Promise<Tail> {
  const [info, s] = await Promise.all([agentInfo(file), stat(file.path).catch(() => undefined)]);
  const ctx = newContext(file.sessionId, info.agent);
  // Records without their own timestamp (titles, cost) that come before any
  // timestamped record get the file's modified time instead of 1970.
  if (s) ctx.lastTs = s.mtime.toISOString();
  return { file, ctx, offset: startAt, rest: Buffer.alloc(0), busy: false, again: false };
}

export function committed(t: Tail): number {
  return t.offset - t.rest.length;
}

const CHUNK = 1 << 20;
const NL = 0x0a;

/** Read whatever was appended since last time and emit its events. */
export async function readNew(t: Tail, emit: (e: CrewEvent) => void): Promise<void> {
  if (t.busy) {
    t.again = true;
    return;
  }
  t.busy = true;
  try {
    do {
      t.again = false;
      const s = await stat(t.file.path).catch(() => undefined);
      if (!s) return;
      if (s.size < t.offset) {
        // File was replaced or truncated: start over.
        t.offset = 0;
        t.rest = Buffer.alloc(0);
      }
      if (s.size === t.offset) continue;
      const fh = await open(t.file.path, 'r');
      try {
        const buf = Buffer.alloc(CHUNK);
        while (t.offset < s.size) {
          const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, s.size - t.offset), t.offset);
          if (bytesRead === 0) break;
          t.offset += bytesRead;
          const data = t.rest.length ? Buffer.concat([t.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
          const last = data.lastIndexOf(NL);
          if (last === -1) {
            t.rest = Buffer.from(data);
            continue;
          }
          t.rest = Buffer.from(data.subarray(last + 1));
          for (const line of data.toString('utf8', 0, last).split('\n')) if (line) for (const e of parseLine(line, t.ctx).events) emit(e);
        }
      } finally {
        await fh.close();
      }
    } while (t.again);
  } finally {
    t.busy = false;
  }
}
