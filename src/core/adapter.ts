// What every agent runtime (Claude Code now; Codex, OpenCode later) provides.
import type { Capabilities, CrewEvent } from './event.ts';

export interface Offsets {
  get(path: string): number | undefined;
  set(path: string, offset: number): void;
}

export interface StartOptions {
  /** Only backfill files changed in this window; older history waits for importAll. */
  backfillMs: number;
  /** Where each source file was read up to, so a restart resumes instead of re-reading. */
  offsets: Offsets;
}

export interface Running {
  stop(): void;
  /** Read every source file, oldest history included. */
  importAll(onProgress: (done: number, total: number) => void): Promise<void>;
}

export interface Adapter {
  runtime: string;
  capabilities: Capabilities;
  start(emit: (e: CrewEvent) => void, opts: StartOptions): Promise<Running>;
  /** Turn one hook payload into events, if this runtime has hooks. */
  fromHook?(payload: unknown): CrewEvent[];
}
