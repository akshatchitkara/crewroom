// GitHub Copilot CLI session events -> CrewEvents. EXPERIMENTAL.
// Layout from third-party parsers (llm-tokei copilot_cli.rs; toolpath-copilot, which checked
// a real capture at Copilot CLI 1.0.67), read 15 Dec 2026. Each line of
// session-state/<id>/events.jsonl is {"type", "id", "timestamp", "data": {...}}.
// Unknown types are counted, never fatal. Tool output is read only to count tests.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { fingerprint } from '../../core/fingerprint.ts';
import { clip, redact, safePath } from '../../core/redact.ts';
import { looksLikeTestRun, parseTestCounts } from '../claude-code/tests.ts';

export const RUNTIME = 'copilot';

export const USED = new Set(['session.start', 'session.model_change', 'user.message', 'assistant.message', 'tool.execution_start', 'tool.execution_complete', 'session.shutdown']);
export const IGNORED = new Set(['system.message', 'session.compaction_complete', 'session.compaction_start', 'assistant.turn_start', 'assistant.turn_end', 'session.info']);

export interface CopilotContext {
  sessionId: string;
  project?: string;
  branch?: string;
  model?: string;
  lastTs: string;
  toolNames: Map<string, string>;
  commands: Map<string, string>;
  cmds?: Map<string, { head: string; hash: string }>;
}

export function newCopilotContext(sessionId: string): CopilotContext {
  return { sessionId, lastTs: new Date(0).toISOString(), toolNames: new Map(), commands: new Map() };
}

type Rec = Record<string, any>;
export type LineResult = { status: 'used' | 'ignored' | 'unknown' | 'bad'; type?: string; events: CrewEvent[] };

export function parseCopilotLine(line: string, ctx: CopilotContext): LineResult {
  let rec: Rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return { status: 'bad', events: [] };
  }
  const type = typeof rec?.type === 'string' ? rec.type : undefined;
  if (!type) return { status: 'unknown', events: [] };
  if (IGNORED.has(type)) return { status: 'ignored', type, events: [] };
  if (!USED.has(type)) return { status: 'unknown', type, events: [] };
  if (typeof rec.timestamp === 'string') ctx.lastTs = rec.timestamp;
  const d: Rec = rec.data && typeof rec.data === 'object' ? rec.data : {};
  const key = typeof rec.id === 'string' ? rec.id : `${type}:${ctx.lastTs}`;

  const base = (kind: CrewEvent['kind'], k: string): CrewEvent => ({
    v: 1,
    id: eventId(RUNTIME, ctx.sessionId, k, kind),
    ts: ctx.lastTs,
    runtime: RUNTIME,
    source: 'transcript',
    kind,
    session: { id: ctx.sessionId, project: ctx.project, branch: ctx.branch },
    agent: null,
  });

  const events: CrewEvent[] = [];
  switch (type) {
    case 'session.start': {
      // The working folder is not confirmed in the event; try the likely places.
      const cwd = [d.cwd, d.context?.cwd, d.workingDirectory, d.context?.gitRoot].find((v) => typeof v === 'string' && v);
      if (cwd) ctx.project ??= cwd;
      if (typeof d.context?.branch === 'string') ctx.branch = d.context.branch;
      if (typeof d.selectedModel === 'string') ctx.model ??= d.selectedModel;
      break;
    }
    case 'session.model_change':
      if (typeof d.newModel === 'string') ctx.model = d.newModel;
      break;
    case 'user.message': {
      const text = typeof d.content === 'string' ? d.content : '';
      if (!text.trim() || text.trimStart().startsWith('<')) break;
      const e = base('prompt', `prompt:${key}`);
      e.text = redact(text);
      events.push(e);
      break;
    }
    case 'assistant.message':
      // Only output tokens are reported per message; input tokens are not in the events.
      if (typeof d.outputTokens === 'number' && d.outputTokens > 0) {
        const e = base('usage', `usage:${key}`);
        e.model = ctx.model;
        e.usage = { in: 0, out: d.outputTokens, cacheRead: 0, cacheWrite: 0 };
        events.push(e);
      }
      break;
    case 'tool.execution_start': {
      const callId = typeof d.toolCallId === 'string' ? d.toolCallId : undefined;
      if (!callId) break;
      const name = typeof d.toolName === 'string' ? d.toolName : 'unknown';
      const args: Rec = d.arguments && typeof d.arguments === 'object' ? d.arguments : {};
      const shell = /^(bash|shell|powershell|run_in_terminal)$/i.test(name);
      const command = shell && typeof args.command === 'string' ? args.command : undefined;
      const files = [args.path, args.file_path, args.filePath].filter((v): v is string => typeof v === 'string').map(safePath);
      const label = shell ? 'Bash' : name;
      const summary = (shell ? (args.description || command) : files[0]) as string | undefined;
      ctx.toolNames.set(callId, label);
      if (command) ctx.commands.set(callId, `${command} ${args.description ?? ''}`);
      const e = base('tool.start', callId);
      e.model = ctx.model;
      const cmd = command ? fingerprint(command) : undefined;
      if (cmd) (ctx.cmds ??= new Map()).set(callId, cmd);
      e.tool = { name: label, useId: callId, summary: typeof summary === 'string' && summary ? clip(redact(summary), 120) : undefined, files: files.length ? files : undefined, ...(cmd ? { cmd } : {}) };
      events.push(e);
      break;
    }
    case 'tool.execution_complete': {
      const callId = typeof d.toolCallId === 'string' ? d.toolCallId : undefined;
      if (!callId) break;
      const e = base('tool.end', callId);
      const cmd = ctx.cmds?.get(callId);
      ctx.cmds?.delete(callId);
      e.tool = { name: ctx.toolNames.get(callId) ?? 'unknown', useId: callId, ok: !d.error && d.success !== false, ...(cmd ? { cmd } : {}) };
      const command = ctx.commands.get(callId);
      if (command && looksLikeTestRun(command)) {
        const r = d.result ?? {};
        const tests = parseTestCounts(typeof r.detailedContent === 'string' ? r.detailedContent : typeof r.content === 'string' ? r.content : '');
        if (tests) e.tests = tests;
      }
      ctx.commands.delete(callId);
      ctx.toolNames.delete(callId);
      events.push(e);
      break;
    }
    case 'session.shutdown':
      events.push(base('session.end', 'shutdown'));
      break;
  }
  return { status: 'used', type, events };
}
