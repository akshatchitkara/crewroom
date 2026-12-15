// Codex CLI hook payloads -> CrewEvents. EXPERIMENTAL.
// Fields from the Codex hooks docs (learn.chatgpt.com/docs/hooks, read 15 Dec 2026):
// every hook gets session_id, cwd, hook_event_name and model on stdin.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { fingerprint } from '../../core/fingerprint.ts';
import { clip, redact } from '../../core/redact.ts';
import { RUNTIME } from './parse.ts';

type Rec = Record<string, any>;

/** Events crewroom asks Codex to send. No per-tool-call hooks. */
export const CODEX_HOOK_EVENTS = ['PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'] as const;

export function fromCodexHook(payload: unknown): CrewEvent[] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as Rec;
  const sessionId = typeof p.session_id === 'string' ? p.session_id : undefined;
  const name = typeof p.hook_event_name === 'string' ? p.hook_event_name : undefined;
  if (!sessionId || !name) return [];
  const ts = new Date().toISOString();
  const agent = typeof p.agent_id === 'string' ? { id: p.agent_id, type: typeof p.agent_type === 'string' ? p.agent_type : undefined } : null;
  const base = (kind: CrewEvent['kind'], id: string): CrewEvent => ({
    v: 1, id, ts, runtime: RUNTIME, source: 'hook', kind,
    session: { id: sessionId, project: typeof p.cwd === 'string' ? p.cwd : undefined },
    agent, model: typeof p.model === 'string' ? p.model : undefined,
  });
  const once = (kind: CrewEvent['kind']) => eventId('hook', RUNTIME, sessionId, agent?.id, name, kind, ts);

  switch (name) {
    case 'PermissionRequest': {
      const e = base('needs_input', once('needs_input'));
      const tool = typeof p.tool_name === 'string' ? p.tool_name : 'a tool';
      const why = p.tool_input?.description ?? p.tool_input?.command;
      e.needs = { type: 'permission', text: clip(redact(`Allow ${tool}${typeof why === 'string' && why ? `: ${why}` : ''}?`), 200) };
      const cmd = typeof p.tool_input?.command === 'string' ? fingerprint(p.tool_input.command) : undefined;
      if (cmd) e.tool = { name: 'Bash', cmd };
      return [e];
    }
    case 'Stop': {
      // The turn is over: Codex waits for your next prompt.
      const e = base('needs_input', once('needs_input'));
      e.agent = null;
      e.needs = { type: 'idle', text: 'Finished its turn and is waiting for you' };
      return agent ? [] : [e];
    }
    case 'SubagentStart':
      return agent ? [base('agent.start', eventId(RUNTIME, sessionId, agent.id, 'start', 'agent.start'))] : [];
    case 'SubagentStop':
      return agent ? [base('agent.stop', eventId(RUNTIME, sessionId, agent.id, 'finished', 'agent.stop'))] : [];
    case 'SessionEnd':
      return [{ ...base('session.end', eventId(RUNTIME, sessionId, 'session.end', ts)), agent: null }];
  }
  return [];
}
