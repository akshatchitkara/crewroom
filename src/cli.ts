#!/usr/bin/env node
// crewroom command line.
//   crewroom [--port N] [--no-open]          start the console
//   crewroom import                          read all history into the local database
//   crewroom hooks install [--scope user|project] [--yes] [--port N]
//   crewroom hooks remove  [--scope user|project] [--yes]
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { claudeCode } from './adapters/claude-code/index.ts';
import { startApp } from './app.ts';
import { hasCrewroom, HOOK_EVENTS, hookCommand, PLUGIN_ID, pluginEnabled, withCrewroom, withoutCrewroom } from './hooks-install.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    open: { type: 'boolean', default: true },
    'no-open': { type: 'boolean' },
    scope: { type: 'string', default: 'user' },
    yes: { type: 'boolean', short: 'y' },
    help: { type: 'boolean', short: 'h' },
  },
});

const HOME = process.env.CREWROOM_HOME ?? join(homedir(), '.crewroom');
const PORT = Number(values.port ?? process.env.CREWROOM_PORT ?? 4870);
const BACKFILL_HOURS = Number(process.env.CREWROOM_BACKFILL_HOURS ?? 24);
const adapters = [claudeCode];

function usage(): never {
  console.log(`crewroom: see what your coding agents are doing

  crewroom [--port N] [--no-open]                 start the console (default port 4870)
  crewroom import                                 read all history into the local database
  crewroom hooks install [--scope user|project]   add crewroom's hooks to Claude Code settings
  crewroom hooks remove  [--scope user|project]   take them out again

Data lives in ${HOME}. Nothing leaves this machine.`);
  process.exit(0);
}

function openBrowser(url: string) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function confirm(question: string): Promise<boolean> {
  if (values.yes) return true;
  if (!process.stdin.isTTY) {
    console.error('Not a terminal: re-run with --yes to confirm.');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function settingsPath(scope: string): string {
  if (scope === 'project') return resolve('.claude', 'settings.local.json'); // personal, never the shared settings.json
  if (scope === 'user') return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json');
  console.error(`Unknown scope "${scope}". Use user or project.`);
  process.exit(2);
}

async function hooks(action: string | undefined) {
  if (action !== 'install' && action !== 'remove') usage();
  const path = settingsPath(values.scope!);
  let settings: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      console.error(`${path} is not valid JSON. Nothing was changed.`);
      process.exit(1);
    }
  }
  if (action === 'install') {
    const files = [settingsPath('user'), resolve('.claude', 'settings.json'), resolve('.claude', 'settings.local.json')];
    const viaPlugin = files.some((f) => {
      try {
        return pluginEnabled(JSON.parse(readFileSync(f, 'utf8')));
      } catch {
        return false;
      }
    });
    if (viaPlugin) {
      console.log(`The ${PLUGIN_ID} plugin is enabled and already sends these events. Nothing was changed.`);
      return;
    }
  }
  const headerFile = process.env.CREWROOM_HOME ? join(HOME, 'hook-header') : '$HOME/.crewroom/hook-header';
  const command = hookCommand(PORT, headerFile);
  const next = action === 'install' ? withCrewroom(settings, command) : withoutCrewroom(settings);
  if (JSON.stringify(next) === JSON.stringify(settings)) {
    console.log(action === 'install' ? 'crewroom hooks are already installed.' : 'No crewroom hooks to remove.');
    return;
  }

  console.log(`File: ${path}`);
  if (action === 'install') {
    console.log(`${hasCrewroom(settings) ? 'Replace' : 'Add'} one hook on: ${HOOK_EVENTS.join(', ')}`);
    console.log(`Command:\n  ${command}`);
    console.log('Your other hooks stay as they are. Normal tool calls are not hooked, so they pay nothing.');
  } else {
    console.log('Remove the crewroom hooks. Your other hooks stay as they are.');
  }
  if (!(await confirm('Write this change?'))) {
    console.log('Nothing was changed.');
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const backup = `${path}.crewroom-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(path, backup);
    console.log(`Backup: ${backup}`);
  }
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
  console.log(action === 'install' ? 'Installed. Start crewroom to see permission prompts in the inbox.' : 'Removed.');
}

async function importAll() {
  // Same database as the running console; WAL mode lets both write. Port 0: no clash with a running console.
  const app = await startApp({ port: 0, home: HOME, backfillHours: 0, adapters });
  const res = await fetch(`${app.url}/api/import`, { method: 'POST', headers: { 'x-crewroom-ui': '1' } });
  if (!res.ok) throw new Error(`import failed to start: ${res.status}`);
  let last = '';
  for (;;) {
    const s = (await (await fetch(`${app.url}/api/import`)).json()) as { running: boolean; done: number; total: number; error: string | null };
    const line = `${s.done}/${s.total} files`;
    if (line !== last) process.stdout.write(`\r${line}`);
    last = line;
    if (!s.running) {
      process.stdout.write('\n');
      if (s.error) throw new Error(s.error);
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await app.close();
  console.log('History imported.');
}

async function serve() {
  const app = await startApp({ port: PORT, home: HOME, backfillHours: BACKFILL_HOURS, adapters, log: (m) => console.log(`crewroom: ${m}`) });
  console.log(`crewroom: ${app.url}  (${app.sessions()} sessions from the last ${BACKFILL_HOURS}h)`);
  if (values.open && !values['no-open']) openBrowser(app.url);
  const stop = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  if (values.help) usage();
  const [cmd, sub] = positionals;
  if (!cmd) await serve();
  else if (cmd === 'import') await importAll();
  else if (cmd === 'hooks') await hooks(sub);
  else usage();
} catch (err) {
  const msg = String((err as Error)?.message ?? err);
  console.error(/EADDRINUSE/.test(msg) ? `Port ${PORT} is busy. Is crewroom already running? Try --port.` : `crewroom: ${msg}`);
  process.exit(1);
}
