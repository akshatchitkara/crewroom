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

/** The Claude Code plugin in this repository (plugins/crewroom-hooks) as Claude Code names it. */
export const PLUGIN_ID = 'crewroom-hooks@crewroom';
export const DEFAULT_PORT = 4870;

/** hooks/hooks.json of the plugin: the same command on the same events, on the default port. */
export function pluginHooksJson(): Json {
  const command = hookCommand(DEFAULT_PORT, '$HOME/.crewroom/hook-header');
  return { hooks: Object.fromEntries(HOOK_EVENTS.map((e) => [e, [{ hooks: [{ type: 'command', command, timeout: 2 }] }]])) };
}

export function pluginEnabled(settings: Json): boolean {
  return settings?.enabledPlugins?.[PLUGIN_ID] === true;
}

export function hasCrewroom(settings: Json): boolean {
  return JSON.stringify(withoutCrewroom(settings)) !== JSON.stringify(settings);
}
