// Codex CLI rollout records -> CrewEvents. EXPERIMENTAL.
// Layout checked against openai/codex source on 15 Dec 2026 (codex-rs/history/src/rollout_payload.rs,
// codex-rs/protocol/src/protocol.rs and models.rs): each line is
//   {"timestamp": "...Z", "type": "<snake_case item>", "payload": {...}}
// The format is internal to Codex and changes between releases, so unknown types
// are counted, never fatal. Tool output is read only to count tests; it is never stored.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { fingerprint } from '../../core/fingerprint.ts';
import { clip, redact, safePath } from '../../core/redact.ts';
import { looksLikeTestRun, parseTestCounts } from '../claude-code/tests.ts';

export const RUNTIME = 'codex';

export const USED = new Set(['session_meta', 'turn_context', 'response_item', 'event_msg']);
export const IGNORED = new Set([
  'compacted', 'token_usage_record', 'world_state', 'retained_context', 'security_risk_score',
  'dynamic_tools_updated', 'inter_agent_communication', 'inter_agent_communication_metadata', 'realtime_item',
]);

export interface CodexContext {
  sessionId: string;
  agent: { id: string; type?: string } | null;
  project?: string;
  branch?: string;
  model?: string;
  lastTs: string;
  /** Last cumulative token total seen, so a repeated token_count is counted once. */
  totalTokens: number;
  toolNames: Map<string, string>;
  /** Shell command per call id, kept only to decide whether its output is a test run. */
  commands: Map<string, string>;
  cmds?: Map<string, { head: string; hash: string }>;
}

export function newCodexContext(fallbackSessionId: string): CodexContext {
  return { sessionId: fallbackSessionId, agent: null, lastTs: new Date(0).toISOString(), totalTokens: 0, toolNames: new Map(), commands: new Map() };
}

export type LineResult = { status: 'used' | 'ignored' | 'unknown' | 'bad'; type?: string; events: CrewEvent[] };
type Rec = Record<string, any>;

export function parseCodexLine(line: string, ctx: CodexContext): LineResult {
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
  const p: Rec = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};

  const base = (kind: CrewEvent['kind'], key: string): CrewEvent => ({
    v: 1,
    id: eventId(RUNTIME, ctx.sessionId, ctx.agent?.id, key, kind),
    ts: ctx.lastTs,
    runtime: RUNTIME,
    source: 'transcript',
    kind,
    session: { id: ctx.sessionId, project: ctx.project, branch: ctx.branch },
    agent: ctx.agent,
  });

  const events: CrewEvent[] = [];
  switch (type) {
    case 'session_meta': {
      // session_id is the root thread; a sub-agent thread has its own id under it.
      const id = str(p.id);
      const root = str(p.session_id) ?? id;
      if (root) ctx.sessionId = root;
      if (id && root && id !== root) {
        const role = str(p.agent_role) ?? str(p.agent_nickname) ?? str(p.source?.subagent?.thread_spawn?.agent_role);
        ctx.agent = { id, type: role ?? 'sub-agent' };
        events.push(base('agent.start', `start:${id}`));
      }
      if (str(p.cwd)) ctx.project = p.cwd;
      if (str(p.git?.branch)) ctx.branch = p.git.branch;
      break;
    }
    case 'turn_context':
      if (str(p.cwd)) ctx.project = p.cwd;
      if (str(p.model)) ctx.model = p.model;
      break;
    case 'response_item':
      events.push(...fromResponseItem(p, ctx, base));
      break;
    case 'event_msg':
      if (p.type === 'token_count' && p.info) {
        const total = p.info.total_token_usage;
        const last = p.info.last_token_usage;
        const t = num(total?.total_tokens);
        if (last && t > ctx.totalTokens) {
          ctx.totalTokens = t;
          const e = base('usage', `usage:${t}`);
          e.model = ctx.model;
          const cached = num(last.cached_input_tokens);
          // OpenAI counts cached tokens inside input_tokens; crewroom keeps them apart.
          e.usage = { in: Math.max(0, num(last.input_tokens) - cached), out: num(last.output_tokens), cacheRead: cached, cacheWrite: num(last.cache_write_input_tokens) };
          events.push(e);
        }
      }
      break;
  }
  return { status: 'used', type, events };
}

const SHELL_TOOLS = new Set(['shell', 'container.exec', 'exec_command', 'shell_command', 'local_shell']);

function fromResponseItem(p: Rec, ctx: CodexContext, base: (k: CrewEvent['kind'], key: string) => CrewEvent): CrewEvent[] {
  const out: CrewEvent[] = [];
  switch (p.type) {
    case 'message': {
      if (p.role !== 'user' || ctx.agent) break; // a sub-agent's first "user" message is its brief, not you
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((c: Rec) => c?.type === 'input_text' && typeof c.text === 'string')
        .map((c: Rec) => c.text)
        .join('\n');
      // Codex injects context (environment, AGENTS.md, instructions) as user messages in tags.
      const trimmed = text.trimStart();
      if (!trimmed || trimmed.startsWith('<') || trimmed.startsWith('# AGENTS.md')) break;
      const e = base('prompt', `prompt:${ctx.lastTs}:${text.length}`);
      e.text = redact(text);
      out.push(e);
      break;
    }
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call': {
      const callId = str(p.call_id) ?? str(p.id);
      if (!callId) break;
      const name = p.type === 'local_shell_call' ? 'local_shell' : str(p.name) ?? 'unknown';
      const input = p.type === 'function_call' ? parseArgs(p.arguments) : p.type === 'local_shell_call' ? (p.action ?? {}) : { input: p.input };
      const { label, summary, files, command } = describe(name, input);
      ctx.toolNames.set(callId, label);
      if (command) ctx.commands.set(callId, command);
      const e = base('tool.start', callId);
      e.model = ctx.model;
      const cmd = command ? fingerprint(command) : undefined;
      if (cmd) (ctx.cmds ??= new Map()).set(callId, cmd);
      e.tool = { name: label, useId: callId, summary, files, ...(cmd ? { cmd } : {}) };
      out.push(e);
      break;
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const callId = str(p.call_id);
      if (!callId) break;
      const name = ctx.toolNames.get(callId) ?? 'unknown';
      const e = base('tool.end', callId);
      const output = p.output;
      const ok = typeof output === 'object' && output !== null && typeof output.success === 'boolean' ? output.success : !/^error|exit code: [1-9]/i.test(outputText(output).slice(0, 200));
      const cmd = ctx.cmds?.get(callId);
      ctx.cmds?.delete(callId);
      e.tool = { name, useId: callId, ok, ...(cmd ? { cmd } : {}) };
      const command = ctx.commands.get(callId);
      if (command && looksLikeTestRun(command)) {
        const tests = parseTestCounts(outputText(output));
        if (tests) e.tests = tests;
      }
      ctx.commands.delete(callId);
      ctx.toolNames.delete(callId);
      out.push(e);
      break;
    }
    case 'web_search_call': {
      const e = base('tool.start', str(p.id) ?? `web:${ctx.lastTs}`);
      const q = p.action?.query;
      e.tool = { name: 'WebSearch', summary: typeof q === 'string' ? clip(redact(q), 120) : undefined };
      out.push(e);
      break;
    }
  }
  return out;
}

/** Tool label, short redacted summary and file paths. Shell commands are labelled Bash, as in Claude Code. */
function describe(name: string, input: Rec): { label: string; summary?: string; files?: string[]; command?: string } {
  if (SHELL_TOOLS.has(name)) {
    const cmd = Array.isArray(input.command) ? shellString(input.command) : typeof input.command === 'string' ? input.command : typeof input.cmd === 'string' ? input.cmd : '';
    return { label: 'Bash', summary: cmd ? clip(redact(cmd), 120) : undefined, command: cmd };
  }
  if (name === 'apply_patch') {
    const patch = typeof input.input === 'string' ? input.input : typeof input.patch === 'string' ? input.patch : '';
    const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => safePath(m[1].trim()));
    return { label: 'Edit', summary: files[0], files: files.length ? files : undefined };
  }
  const path = [input.path, input.file_path].find((v) => typeof v === 'string') as string | undefined;
  const files = path ? [safePath(path)] : undefined;
  return { label: name, summary: files?.[0], files };
}

/** ["bash","-lc","npm test"] -> "npm test". */
function shellString(argv: unknown[]): string {
  const parts = argv.filter((a): a is string => typeof a === 'string');
  const i = parts.findIndex((a) => a === '-lc' || a === '-c');
  return i >= 0 && parts[i + 1] ? parts[i + 1] : parts.join(' ');
}

function parseArgs(args: unknown): Rec {
  if (typeof args !== 'string') return typeof args === 'object' && args ? (args as Rec) : {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object') {
    const c = (output as Rec).content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  }
  return '';
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
