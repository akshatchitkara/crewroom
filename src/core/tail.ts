// Follow append-only JSONL files as an agent writes to them. Used by every adapter.
// Leftover bytes after the last newline are kept as raw bytes: a newline byte never
// occurs inside a multi-byte UTF-8 character, so splitting on it is always safe,
// and `committed` (offset minus leftovers) is a resume point on a line boundary.
import { open, stat } from 'node:fs/promises';
import type { CrewEvent } from './event.ts';

export interface Tail {
  path: string;
  /** Turns one complete line into events. Each tail has its own parser state. */
  parse: (line: string) => CrewEvent[];
  offset: number;
  rest: Buffer;
  busy: boolean;
  again: boolean;
}

export function makeTail(path: string, startAt: number, parse: (line: string) => CrewEvent[]): Tail {
  return { path, parse, offset: startAt, rest: Buffer.alloc(0), busy: false, again: false };
}

export function committed(t: Tail): number {
  return t.offset - t.rest.length;
}

const CHUNK = 1 << 20;
const NL = 0x0a;

const NON_SPACE = /\S/;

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
      const s = await stat(t.path).catch(() => undefined);
      if (!s) return;
      if (s.size < t.offset) {
        // File was replaced or truncated: start over.
        t.offset = 0;
        t.rest = Buffer.alloc(0);
      }
      if (s.size === t.offset) continue;
      const fh = await open(t.path, 'r');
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
          // NON_SPACE stops at the first character; trim() would copy lines that can be megabytes long.
          for (const line of data.toString('utf8', 0, last).split('\n')) if (NON_SPACE.test(line)) for (const e of t.parse(line)) emit(e);
        }
      } finally {
        await fh.close();
      }
    } while (t.again);
  } finally {
    t.busy = false;
  }
}
