// Add or remove crewroom's hooks in a Claude Code settings file.
// Pure functions here; the command line does the reading, asking and writing.

/** Only events transcripts cannot show. No per-tool-call hooks, so tool calls pay nothing. */
export const HOOK_EVENTS = ['Notification', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'SessionEnd', 'UserPromptSubmit'] as const;

export const MARKER = '# crewroom';

type Json = Record<string, any>;

/** One curl call: silent, 0.3 s cap, never fails, so Claude Code is never slowed or blocked. */
export function hookCommand(port: number, headerFile: string, path = '/api/hook'): string {
  const header = headerFile.includes(' ') || headerFile.includes('$') ? `"${headerFile}"` : headerFile;
  return `curl -s -m 0.3 -o /dev/null -H @${header} -H 'content-type: application/json' --data-binary @- http://127.0.0.1:${port}${path} || true ${MARKER}`;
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

/** Claude Code settings and Codex hooks.json share this shape: { hooks: { Event: [{ hooks: [handler] }] } }. */
export function withCrewroom(settings: Json, command: string, events: readonly string[] = HOOK_EVENTS): Json {
  const out = withoutCrewroom(settings);
  out.hooks ??= {};
  for (const event of events) {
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

/** Copilot CLI: crewroom's own file in ~/.copilot/hooks/, so no other hook file is touched.
 *  The event goes in the URL because Copilot's camelCase payloads may not name it. */
export function copilotHooksFile(port: number, headerFile: string, events: readonly string[]): Json {
  return {
    version: 1,
    hooks: Object.fromEntries(events.map((e) => [e, [{ type: 'command', bash: hookCommand(port, headerFile, `/api/hook/copilot/${e}`), timeoutSec: 2 }]])),
  };
}

/** Settings with one more permissions.allow rule (unchanged if it is already there). Other keys are kept. */
export function withAllowRule(settings: Record<string, any>, rule: string): Record<string, any> {
  const permissions = { ...(settings.permissions ?? {}) };
  const allow: unknown[] = Array.isArray(permissions.allow) ? [...permissions.allow] : [];
  if (!allow.includes(rule)) allow.push(rule);
  return { ...settings, permissions: { ...permissions, allow } };
}

/** Settings without that rule; an empty allow list (and then empty permissions) is removed. */
export function withoutAllowRule(settings: Record<string, any>, rule: string): Record<string, any> {
  if (!Array.isArray(settings.permissions?.allow)) return settings;
  const allow = settings.permissions.allow.filter((r: unknown) => r !== rule);
  const { allow: _drop, ...restPermissions } = settings.permissions;
  const permissions = allow.length ? { ...restPermissions, allow } : restPermissions;
  const { permissions: _p, ...rest } = settings;
  return Object.keys(permissions).length ? { ...rest, permissions } : rest;
}
