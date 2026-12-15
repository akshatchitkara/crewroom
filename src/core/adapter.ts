// What every agent runtime (Claude Code, Codex CLI, Copilot CLI, ...) provides.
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
  /** Store a batch of events at once (one database transaction). Falls back to emitting one by one. */
  emitMany?: (events: CrewEvent[]) => void;
  /** Start-up progress: files read so far out of the files to backfill. */
  progress?: (done: number, total: number) => void;
}

export interface Running {
  stop(): void;
  /** Read every source file, oldest history included. */
  importAll(onProgress: (done: number, total: number) => void): Promise<void>;
}

export interface Adapter {
  runtime: string;
  /** Name shown in the UI, for example "Codex CLI". */
  label: string;
  /** Built from documented or third-party formats without real sessions to check against. */
  experimental: boolean;
  capabilities: Capabilities;
  /** Is this tool used on this machine? Adapters for absent tools are not started. */
  present(): boolean;
  /** The command that reopens a session in its own tool. */
  resumeCommand(sessionId: string): string;
  start(emit: (e: CrewEvent) => void, opts: StartOptions): Promise<Running>;
  /** Turn one hook payload into events, if this runtime has hooks. `event` comes from the URL when the payload lacks it. */
  fromHook?(payload: unknown, event?: string): CrewEvent[];
}
