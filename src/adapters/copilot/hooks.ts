// GitHub Copilot CLI hook payloads -> CrewEvents. EXPERIMENTAL.
// From the Copilot hooks reference (docs.github.com/en/copilot/reference/hooks-configuration,
// read 15 Dec 2026): camelCase payloads with sessionId and cwd. The event name is not
// reliably in the payload, so crewroom's hook puts it in the URL: /api/hook/copilot/<event>.
import { type CrewEvent, eventId } from '../../core/event.ts';
import { clip, redact } from '../../core/redact.ts';
import { RUNTIME } from './parse.ts';

type Rec = Record<string, any>;

export const COPILOT_HOOK_EVENTS = ['permissionRequest', 'notification', 'subagentStart', 'subagentStop', 'sessionEnd'] as const;

export function fromCopilotHook(payload: unknown, event?: string): CrewEvent[] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as Rec;
  const sessionId = typeof p.sessionId === 'string' ? p.sessionId : typeof p.session_id === 'string' ? p.session_id : undefined;
  const name = event ?? (typeof p.hook_event_name === 'string' ? p.hook_event_name : undefined);
  if (!sessionId || !name) return [];
  const ts = new Date().toISOString();
  const agentId = typeof p.agentId === 'string' ? p.agentId : undefined;
  const agent = agentId ? { id: agentId, type: [p.agentType, p.agentName, p.agentDisplayName].find((v) => typeof v === 'string') } : null;
  const base = (kind: CrewEvent['kind'], id: string): CrewEvent => ({
    v: 1, id, ts, runtime: RUNTIME, source: 'hook', kind,
    session: { id: sessionId, project: typeof p.cwd === 'string' ? p.cwd : undefined },
    agent,
  });
  const once = (kind: CrewEvent['kind']) => eventId('hook', RUNTIME, sessionId, agentId, name, kind, ts);

  switch (name) {
    case 'permissionRequest': {
      const e = base('needs_input', once('needs_input'));
      e.agent = null;
      const tool = typeof p.toolName === 'string' ? p.toolName : undefined;
      e.needs = { type: 'permission', text: clip(redact(tool ? `Allow ${tool}?` : 'Copilot is asking for permission'), 200) };
      return [e];
    }
    case 'notification': {
      const kind = String(p.notification_type ?? p.notificationType ?? '');
      const text = typeof p.message === 'string' ? p.message : undefined;
      const type = /permission/i.test(kind) ? 'permission' : /idle|input/i.test(kind) ? 'idle' : /question|elicit/i.test(kind) ? 'question' : undefined;
      if (!type) return [];
      const e = base('needs_input', once('needs_input'));
      e.agent = null;
      e.needs = { type, text: text ? clip(redact(text), 200) : undefined };
      return [e];
    }
    case 'subagentStart':
      return agent ? [base('agent.start', eventId(RUNTIME, sessionId, agent.id, 'start', 'agent.start'))] : [];
    case 'subagentStop':
      return agent ? [base('agent.stop', eventId(RUNTIME, sessionId, agent.id, 'finished', 'agent.stop'))] : [];
    case 'sessionEnd':
      return [{ ...base('session.end', eventId(RUNTIME, sessionId, 'shutdown', 'session.end')), agent: null }];
  }
  return [];
}
