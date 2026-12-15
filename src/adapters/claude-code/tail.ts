// A tail for one Claude Code transcript: the shared JSONL tail with this file's parser state.
import { stat } from 'node:fs/promises';
import { committed, makeTail, readNew, type Tail } from '../../core/tail.ts';
import { agentInfo, type TranscriptFile } from './files.ts';
import { newContext, parseLine } from './parse.ts';

export { committed, readNew, type Tail };

export async function newTail(file: TranscriptFile, startAt = 0): Promise<Tail> {
  const [info, s] = await Promise.all([agentInfo(file), stat(file.path).catch(() => undefined)]);
  const ctx = newContext(file.sessionId, info.agent);
  // Records without their own timestamp (titles, cost) that come before any
  // timestamped record get the file's modified time instead of 1970.
  if (s) ctx.lastTs = s.mtime.toISOString();
  return makeTail(file.path, startAt, (line) => parseLine(line, ctx).events);
}
