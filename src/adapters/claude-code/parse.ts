// Claude Code transcript records -> CrewEvents.
// The transcript format is internal to Claude Code and changes between releases,
// so this reads only the record types listed in USED, ignores the ones in IGNORED
// (request bodies and internal bookkeeping, which must never be read for content)
// and counts anything else as unknown instead of failing.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { fingerprint } from '../../core/fingerprint.ts';
import { clip, redact, safePath } from '../../core/redact.ts';
import { looksLikeTestRun, parseTestCounts } from './tests.ts';

export const RUNTIME = 'claude-code';

export const USED = new Set(['user', 'assistant', 'attachment', 'ai-title', 'custom-title', 'agent-name', 'cost-state', 'system']);
export const IGNORED = new Set([
  'api-request', 'api-request-blob', 'api-request-route', 'api-request-shape',
  'data-flow-records', 'data-flow-incomplete', 'file-history-snapshot', 'file-history-delta',
  'queue-operation', 'last-prompt', 'session-owner', 'atis-latch', 'mode', 'tools-used',
  'derived-from', 'artifact-autoreact-ledger', 'summary',
]);

export interface FileContext {
  sessionId: string;
  agent: { id: string; type?: string; description?: string } | null;
  project?: string;
  branch?: string;
  entry?: string;
  lastTs: string;
  seenMessages: Set<string>;
  toolNames: Map<string, string>;
  /** Bash command per tool call, kept only to decide whether its output is a test run. */
  commands: Map<string, string>;
  /** Bash fingerprint per tool call, repeated on its result for the loop detector. */
  cmds: Map<string, { head: string; hash: string }>;
}

export function newContext(sessionId: string, agent: FileContext['agent']): FileContext {
  return { sessionId, agent, lastTs: new Date(0).toISOString(), seenMessages: new Set(), toolNames: new Map(), commands: new Map(), cmds: new Map() };
}

export type LineResult = { status: 'used' | 'ignored' | 'unknown' | 'bad'; type?: string; events: CrewEvent[] };

type Rec = Record<string, any>;

export function parseLine(line: string, ctx: FileContext): LineResult {
  // Request bodies and bookkeeping are a third of the bytes. When the record starts with its type,
  // an ignored one is skipped without parsing it at all.
  if (line.startsWith('{"type":"')) {
    const end = line.indexOf('"', 9);
    const type = end > 9 && end < 60 ? line.slice(9, end) : undefined;
    if (type && IGNORED.has(type)) return { status: 'ignored', type, events: [] };
  }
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
  // system records: only compactions and stop-hook summaries are read, as metadata (owner decision D1).
  if (type === 'system' && rec.subtype !== 'compact_boundary' && rec.subtype !== 'stop_hook_summary') return { status: 'ignored', type, events: [] };

  if (typeof rec.timestamp === 'string') ctx.lastTs = rec.timestamp;
  if (typeof rec.cwd === 'string') ctx.project ??= rec.cwd;
  if (typeof rec.gitBranch === 'string' && rec.gitBranch) ctx.branch = rec.gitBranch;
  if (typeof rec.entrypoint === 'string') ctx.entry ??= rec.entrypoint;

  const base = (kind: CrewEvent['kind'], key: string): CrewEvent => ({
    v: 1,
    id: eventId(RUNTIME, ctx.sessionId, ctx.agent?.id, key, kind),
    ts: ctx.lastTs,
    runtime: RUNTIME,
    source: 'transcript',
    kind,
    session: { id: ctx.sessionId, project: ctx.project, branch: ctx.branch, entry: ctx.entry },
    agent: ctx.agent,
  });

  const events: CrewEvent[] = [];
  switch (type) {
    case 'assistant':
      events.push(...fromAssistant(rec, ctx, base));
      break;
    case 'user':
      events.push(...fromUser(rec, ctx, base));
      break;
    case 'attachment': {
      const a = rec.attachment;
      if (a && typeof a.type === 'string' && a.type.startsWith('hook_') && a.type !== 'hook_additional_context') {
        const e = base('hook', `${rec.uuid}`);
        e.hook = {
          event: a.hookEvent,
          name: typeof a.hookName === 'string' ? clip(redact(a.hookName), 80) : undefined,
          exitCode: typeof a.exitCode === 'number' ? a.exitCode : undefined,
          ms: typeof a.durationMs === 'number' ? a.durationMs : undefined,
          blocked: /block/i.test(a.type) || a.exitCode === 2,
        };
        events.push(e);
      }
      break;
    }
    case 'ai-title':
    case 'custom-title':
    case 'agent-name': {
      const text = rec.customTitle ?? rec.aiTitle ?? rec.agentName;
      if (typeof text === 'string') {
        const e = base('title', `${type}:${text}`);
        e.text = clip(redact(text), 120);
        events.push(e);
      }
      break;
    }
    case 'system':
      if (rec.subtype === 'compact_boundary') {
        const m = rec.compactMetadata ?? {};
        const e = base('compact', `compact:${rec.uuid}`);
        e.compact = { trigger: typeof m.trigger === 'string' ? m.trigger.slice(0, 20) : undefined, pre: num(m.preTokens), post: num(m.postTokens), ms: typeof m.durationMs === 'number' ? m.durationMs : undefined };
        events.push(e);
      } else {
        // Each Stop hook's time. Only the script's file name is kept, never the command line.
        const infos = Array.isArray(rec.hookInfos) ? rec.hookInfos : [];
        infos.forEach((h: Rec, i: number) => {
          if (typeof h?.durationMs !== 'number') return;
          const e = base('hook', `stophook:${rec.uuid}:${i}`);
          e.hook = { event: 'Stop', name: `Stop:${hookScript(h.command)}`, ms: h.durationMs, blocked: rec.preventedContinuation === true };
          events.push(e);
        });
      }
      break;
    case 'cost-state':
      if (typeof rec.totalCostUSD === 'number') {
        const e = base('cost', `cost:${rec.totalCostUSD}`);
        e.costUsd = rec.totalCostUSD;
        if (rec.modelUsage && typeof rec.modelUsage === 'object') {
          e.costByModel = {};
          for (const [m, v] of Object.entries(rec.modelUsage as Rec)) if (typeof v?.costUSD === 'number') e.costByModel[m] = v.costUSD;
        }
        events.push(e);
      }
      break;
  }
  return { status: 'used', type, events };
}

function fromAssistant(rec: Rec, ctx: FileContext, base: (k: CrewEvent['kind'], key: string) => CrewEvent): CrewEvent[] {
  const out: CrewEvent[] = [];
  const msg = rec.message ?? {};
  const model = typeof msg.model === 'string' && msg.model !== '<synthetic>' ? msg.model : undefined;
  // One API message is written as several records (one per content block),
  // each repeating the same usage. Count it once per message id.
  const msgKey = `${msg.id ?? rec.uuid}:${rec.requestId ?? ''}`;
  if (msg.usage && !ctx.seenMessages.has(msgKey)) {
    ctx.seenMessages.add(msgKey);
    const u = msg.usage;
    const e = base('usage', msgKey);
    e.model = model;
    e.usage = {
      in: num(u.input_tokens),
      out: num(u.output_tokens),
      cacheRead: num(u.cache_read_input_tokens),
      cacheWrite: num(u.cache_creation_input_tokens),
      cacheWrite1h: num(u.cache_creation?.ephemeral_1h_input_tokens),
    };
    out.push(e);
  }
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
    ctx.toolNames.set(block.id, block.name);
    const cmd = block.name === 'Bash' && typeof block.input?.command === 'string' ? fingerprint(block.input.command) : undefined;
    if (block.name === 'Bash' && typeof block.input?.command === 'string') ctx.commands.set(block.id, `${block.input.command} ${block.input.description ?? ''}`);
    if (cmd) ctx.cmds.set(block.id, cmd);
    const e = base('tool.start', block.id);
    e.model = model;
    e.tool = { name: block.name, useId: block.id, ...summarise(block.name, block.input ?? {}), ...(cmd ? { cmd } : {}) };
    out.push(e);
    if (block.name === 'AskUserQuestion') {
      const q = base('needs_input', `ask:${block.id}`);
      const first = block.input?.questions?.[0]?.question;
      q.needs = { type: 'question', text: typeof first === 'string' ? clip(redact(first), 200) : undefined };
      q.tool = { name: block.name, useId: block.id };
      out.push(q);
    }
  }
  return out;
}

function fromUser(rec: Rec, ctx: FileContext, base: (k: CrewEvent['kind'], key: string) => CrewEvent): CrewEvent[] {
  const out: CrewEvent[] = [];
  const content = rec.message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type !== 'tool_result') continue;
      const name = ctx.toolNames.get(block.tool_use_id) ?? 'unknown';
      const e = base('tool.end', block.tool_use_id);
      const cmd = ctx.cmds.get(block.tool_use_id);
      e.tool = { name, useId: block.tool_use_id, ok: block.is_error !== true, ...(cmd ? { cmd } : {}) };
      ctx.cmds.delete(block.tool_use_id);
      const command = ctx.commands.get(block.tool_use_id);
      if (name === 'Bash' && command && looksLikeTestRun(command)) {
        const tests = parseTestCounts(resultText(block.content));
        if (tests) e.tests = tests;
      }
      ctx.commands.delete(block.tool_use_id);
      ctx.toolNames.delete(block.tool_use_id);
      out.push(e);
    }
  }
  // A typed prompt: plain text, not a tool result, not a harness-injected message.
  // Sub-agent files carry agentId: their first "user" message is the lead's brief, not you.
  if (rec.isMeta || rec.isCompactSummary || rec.toolUseResult || rec.agentId !== undefined) return out;
  const blocks: Rec[] | null = Array.isArray(content) ? content : null;
  if (blocks?.some((b) => b?.type === 'tool_result')) return out;
  const text = typeof content === 'string' ? content : (blocks ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  // A slash command you typed is stored as "/name" (the Setup view counts it as a use); its arguments are not kept.
  const slash = text.trimStart().startsWith('<command-') ? text.match(/<command-name>\/?([\w:.-]{1,80})<\/command-name>/) : null;
  if (slash) {
    const e = base('prompt', `prompt:${rec.promptId ?? rec.uuid}`);
    e.text = `/${slash[1]}`;
    out.push(e);
  } else if (text.trim() && !text.trimStart().startsWith('<')) {
    // Same key as the hook's prompt_id, so the prompt is stored once.
    const e = base('prompt', `prompt:${rec.promptId ?? rec.uuid}`);
    e.text = redact(text);
    out.push(e);
  }
  return out;
}

function summarise(name: string, input: Rec): { summary?: string; files?: string[] } {
  const files = [input.file_path, input.notebook_path, input.path].filter((p): p is string => typeof p === 'string').map(safePath);
  let summary: string | undefined;
  if (name === 'Bash') summary = typeof input.description === 'string' && input.description ? input.description : input.command;
  else if (name === 'Agent' || name === 'Task') summary = [input.subagent_type, input.description].filter(Boolean).join(': ');
  else if (name === 'Grep' || name === 'Glob') summary = input.pattern;
  else if (name === 'WebFetch') summary = input.url;
  else if (name === 'WebSearch') summary = input.query;
  else if (name === 'Skill') summary = input.skill;
  else if (files.length) summary = files[0];
  return { summary: typeof summary === 'string' && summary ? clip(redact(summary), 120) : undefined, files: files.length ? files : undefined };
}

/** The hook script's file name, e.g. "bash ~/.claude/hooks/check.sh --x" -> "check.sh". */
function hookScript(command: unknown): string {
  if (typeof command !== 'string') return 'hook';
  const word = command.split(/\s+/).find((w) => /[/\\]|\.(sh|js|ts|py|mjs|cjs)$/.test(w)) ?? command.split(/\s+/)[0] ?? 'hook';
  return clip(redact(word.split(/[/\\]/).pop() || 'hook'), 40);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  return '';
}

function num(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}
