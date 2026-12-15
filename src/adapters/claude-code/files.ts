// Where Claude Code keeps transcripts, and what each file belongs to.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { FileContext } from './parse.ts';

export function projectsRoot(): string {
  const base = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  return join(base, 'projects');
}

export interface TranscriptFile {
  path: string;
  sessionId: string;
  agentId?: string;
}

/** Main session: <project>/<session>.jsonl. Sub-agent: <project>/<session>/subagents/agent-<id>.jsonl */
export function classify(root: string, path: string): TranscriptFile | undefined {
  if (!path.endsWith('.jsonl') || !path.startsWith(root + sep)) return undefined;
  const parts = path.slice(root.length + 1).split(sep);
  if (parts.length === 2) return { path, sessionId: basename(parts[1], '.jsonl') };
  if (parts.length === 4 && parts[2] === 'subagents' && parts[3].startsWith('agent-')) {
    return { path, sessionId: parts[1], agentId: basename(parts[3], '.jsonl').slice('agent-'.length) };
  }
  return undefined;
}

export async function listTranscripts(root: string, changedSinceMs = 0): Promise<TranscriptFile[]> {
  let entries: string[];
  try {
    entries = await readdir(root, { recursive: true });
  } catch {
    return [];
  }
  const out: TranscriptFile[] = [];
  for (const rel of entries) {
    const f = classify(root, join(root, rel));
    if (!f) continue;
    if (changedSinceMs > 0) {
      const s = await stat(f.path).catch(() => undefined);
      if (!s || s.mtimeMs < changedSinceMs) continue;
    }
    out.push(f);
  }
  return out;
}

export interface AgentInfo {
  agent: FileContext['agent'];
  finished: boolean;
  mtime?: string;
}

export function metaPath(f: TranscriptFile): string | undefined {
  return f.agentId ? join(dirname(f.path), `agent-${f.agentId}.meta.json`) : undefined;
}

/** Role, description and finished flag of a sub-agent, from the meta file Claude Code writes next to it. */
export async function agentInfo(f: TranscriptFile): Promise<AgentInfo> {
  const path = metaPath(f);
  if (!path || !f.agentId) return { agent: null, finished: false };
  try {
    const [raw, s] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    const meta = JSON.parse(raw);
    return {
      agent: {
        id: f.agentId,
        type: typeof meta.agentType === 'string' ? meta.agentType : undefined,
        description: typeof meta.description === 'string' ? meta.description.slice(0, 120) : undefined,
      },
      finished: meta.finished === true,
      mtime: s.mtime.toISOString(),
    };
  } catch {
    return { agent: { id: f.agentId }, finished: false };
  }
}

/** The transcript a sub-agent meta file belongs to. */
export function transcriptForMeta(root: string, path: string): TranscriptFile | undefined {
  const m = path.match(/agent-([^/\\]+)\.meta\.json$/);
  if (!m) return undefined;
  return classify(root, path.replace(/\.meta\.json$/, '.jsonl'));
}
