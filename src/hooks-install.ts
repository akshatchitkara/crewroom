// Add or remove crewroom's hooks in a Claude Code settings file.
// Pure functions here; the command line does the reading, asking and writing.

/** Only events transcripts cannot show. No per-tool-call hooks, so tool calls pay nothing. */
export const HOOK_EVENTS = ['Notification', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'SessionEnd', 'UserPromptSubmit'] as const;

export const MARKER = '# crewroom';

type Json = Record<string, any>;

/** One curl call: silent, 0.3 s cap, never fails, so Claude Code is never slowed or blocked. */
export function hookCommand(port: number, headerFile: string): string {
  const header = headerFile.includes(' ') || headerFile.includes('$') ? `"${headerFile}"` : headerFile;
  return `curl -s -m 0.3 -o /dev/null -H @${header} -H 'content-type: application/json' --data-binary @- http://127.0.0.1:${port}/api/hook || true ${MARKER}`;
}

const isOurs = (h: unknown) => typeof (h as Json)?.command === 'string' && (h as Json).command.includes(MARKER);

/** Settings without any crewroom hook. Other hooks are kept exactly as they were. */
export function withoutCrewroom(settings: Json): Json {
  const out: Json = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== 'object') return out;
  for (const [event, entries] of Object.entries(out.hooks as Json)) {
    if (!Array.isArray(entries)) continue;
    const kept = entries
      .map((entry: Json) => (Array.isArray(entry?.hooks) ? { ...entry, hooks: entry.hooks.filter((h: unknown) => !isOurs(h)) } : entry))
      .filter((entry: Json) => !Array.isArray(entry?.hooks) || entry.hooks.length > 0);
    if (kept.length) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

export function withCrewroom(settings: Json, command: string): Json {
  const out = withoutCrewroom(settings);
  out.hooks ??= {};
  for (const event of HOOK_EVENTS) {
    out.hooks[event] = [...(Array.isArray(out.hooks[event]) ? out.hooks[event] : []), { hooks: [{ type: 'command', command, timeout: 2 }] }];
  }
  return out;
}

export function hasCrewroom(settings: Json): boolean {
  return JSON.stringify(withoutCrewroom(settings)) !== JSON.stringify(settings);
}
