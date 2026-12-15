// Claude Code hook payloads -> CrewEvents. Hooks add what transcripts cannot show:
// waiting on you, session end, and the exact moment a tool call starts.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { fingerprint } from '../../core/fingerprint.ts';
import { clip, redact, safePath } from '../../core/redact.ts';
import { RUNTIME } from './parse.ts';
import { looksLikeTestRun, parseTestCounts } from './tests.ts';

type Rec = Record<string, any>;

export function fromHook(payload: unknown): CrewEvent[] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as Rec;
  const sessionId = typeof p.session_id === 'string' ? p.session_id : undefined;
  const name = typeof p.hook_event_name === 'string' ? p.hook_event_name : undefined;
  if (!sessionId || !name) return [];
  const ts = new Date().toISOString();
  // Two different prompts in one millisecond must not share an id; the same payload sent twice still does.
  const digest = eventId(JSON.stringify(p));
  const agent = typeof p.agent_id === 'string' ? { id: p.agent_id, type: typeof p.agent_type === 'string' ? p.agent_type : undefined } : null;
  const useId = typeof p.tool_use_id === 'string' ? p.tool_use_id : undefined;
  const base = (kind: CrewEvent['kind'], key: string): CrewEvent => ({
    v: 1,
    // Tool calls and prompts share their id with the transcript copy, so each is stored once.
    id:
      useId && (kind === 'tool.start' || kind === 'tool.end')
        ? eventId(RUNTIME, sessionId, agent?.id, useId, kind)
        : kind === 'prompt' && typeof p.prompt_id === 'string'
          ? eventId(RUNTIME, sessionId, agent?.id, `prompt:${p.prompt_id}`, kind)
          : kind === 'agent.stop' && agent
            ? eventId(RUNTIME, sessionId, agent.id, 'finished', kind)
            : eventId('hook', sessionId, agent?.id, key, kind, ts, digest),
    ts,
    runtime: RUNTIME,
    source: 'hook',
    kind,
    session: { id: sessionId, project: typeof p.cwd === 'string' ? p.cwd : undefined },
    agent,
  });

  const toolName = typeof p.tool_name === 'string' ? p.tool_name : 'unknown';
  const input: Rec = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
  const files = [input.file_path, input.notebook_path].filter((f): f is string => typeof f === 'string').map(safePath);

  switch (name) {
    case 'PreToolUse': {
      const e = base('tool.start', useId ?? toolName);
      const summary = toolName === 'Bash' ? input.description || input.command : files[0];
      e.tool = { name: toolName, useId, summary: typeof summary === 'string' ? clip(redact(summary), 120) : undefined, files: files.length ? files : undefined };
      return [e];
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const e = base('tool.end', useId ?? toolName);
      e.tool = { name: toolName, useId, ok: name === 'PostToolUse' };
      if (toolName === 'Bash' && looksLikeTestRun(`${input.command ?? ''} ${input.description ?? ''}`)) {
        const r = p.tool_response;
        const tests = parseTestCounts(typeof r === 'string' ? r : typeof r?.stdout === 'string' ? r.stdout : '');
        if (tests) e.tests = tests;
      }
      return [e];
    }
    case 'PermissionRequest': {
      const e = base('needs_input', name);
      const summary = toolName === 'Bash' ? input.description || input.command : files[0];
      e.needs = { type: 'permission', text: clip(redact(`Allow ${toolName}${typeof summary === 'string' && summary ? `: ${summary}` : ''}?`), 200) };
      // The command's head lets crewroom suggest a narrow allow rule for prompts that keep coming back.
      const cmd = toolName === 'Bash' && typeof input.command === 'string' ? fingerprint(input.command) : undefined;
      if (cmd) e.tool = { name: 'Bash', cmd };
      return [e];
    }
    case 'Notification': {
      // Only notifications that mean "waiting on you" go to the inbox; others (auth_success,
      // quota and plugin notices, ...) are ignored. Without a type, fall back to the message.
      const text = typeof p.message === 'string' ? p.message : undefined;
      const kind = typeof p.notification_type === 'string' ? p.notification_type : undefined;
      const type: 'permission' | 'question' | 'idle' | undefined =
        kind === undefined
          ? /waiting for your input/i.test(text ?? '') ? 'idle' : /permission/i.test(text ?? '') ? 'permission' : undefined
          : kind === 'permission_prompt' ? 'permission'
          : kind === 'idle_prompt' ? 'idle'
          : kind === 'elicitation_dialog' || kind === 'elicitation_url_dialog' || kind === 'agent_needs_input' ? 'question'
          : undefined;
      if (!type) return [];
      const e = base('needs_input', name);
      e.needs = { type, text: text ? clip(redact(text), 200) : undefined };
      return [e];
    }
    case 'UserPromptSubmit': {
      if (typeof p.prompt !== 'string') return [];
      const e = base('prompt', 'prompt');
      e.text = redact(p.prompt);
      return [e];
    }
    case 'SubagentStart':
      return [base('agent.start', 'agent')];
    case 'SubagentStop':
      return [base('agent.stop', 'agent')];
    case 'SessionEnd':
      return [base('session.end', 'end')];
    default:
      return [];
  }
}
