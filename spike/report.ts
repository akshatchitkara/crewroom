// Spike: run the parser over every local transcript and report, per Claude Code
// version, what was understood, ignored and unknown. Prints counts and type
// names only, never content.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { agentInfo, listTranscripts, projectsRoot } from '../src/adapters/claude-code/files.ts';
import { newContext, parseLine } from '../src/adapters/claude-code/parse.ts';

type Bucket = {
  files: number; subagentFiles: number; subagentsWithRole: number; lines: number; bad: number;
  used: number; ignored: number; unknown: Map<string, number>; kinds: Map<string, number>;
  toolStarts: number; toolEnds: number; unmatchedEnds: number; withTests: number; withCost: number;
  hookEvents: Map<string, number>; missingProject: number;
};
const buckets = new Map<string, Bucket>();
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const started = Date.now();

const files = await listTranscripts(projectsRoot());
for (const f of files) {
  const ctx = newContext(f.sessionId, (await agentInfo(f)).agent);
  let version = 'unknown';
  const local = { lines: 0, bad: 0, used: 0, ignored: 0, unknown: new Map<string, number>(), kinds: new Map<string, number>(), starts: new Set<string>(), ends: 0, unmatched: 0, tests: 0, cost: false, hooks: new Map<string, number>() };
  const rl = createInterface({ input: createReadStream(f.path, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    local.lines++;
    if (version === 'unknown') {
      const m = line.match(/"version":"([^"]+)"/);
      if (m) version = m[1];
    }
    const r = parseLine(line, ctx);
    if (r.status === 'bad') local.bad++;
    else if (r.status === 'used') local.used++;
    else if (r.status === 'ignored') local.ignored++;
    else bump(local.unknown, r.type ?? '(no type)');
    for (const e of r.events) {
      bump(local.kinds, e.kind);
      if (e.kind === 'tool.start' && e.tool?.useId) local.starts.add(e.tool.useId);
      if (e.kind === 'tool.end') {
        local.ends++;
        if (!e.tool?.useId || !local.starts.has(e.tool.useId)) local.unmatched++;
        if (e.tests) local.tests++;
      }
      if (e.kind === 'cost') local.cost = true;
      if (e.kind === 'hook') bump(local.hooks, `${e.hook?.event ?? '?'}${e.hook?.blocked ? ' (blocked)' : ''}`);
    }
  }
  const b = buckets.get(version) ?? { files: 0, subagentFiles: 0, subagentsWithRole: 0, lines: 0, bad: 0, used: 0, ignored: 0, unknown: new Map(), kinds: new Map(), toolStarts: 0, toolEnds: 0, unmatchedEnds: 0, withTests: 0, withCost: 0, hookEvents: new Map(), missingProject: 0 };
  b.files++;
  if (f.agentId) b.subagentFiles++;
  if (ctx.agent?.type) b.subagentsWithRole++;
  b.lines += local.lines; b.bad += local.bad; b.used += local.used; b.ignored += local.ignored;
  for (const [k, v] of local.unknown) b.unknown.set(k, (b.unknown.get(k) ?? 0) + v);
  for (const [k, v] of local.kinds) b.kinds.set(k, (b.kinds.get(k) ?? 0) + v);
  for (const [k, v] of local.hooks) b.hookEvents.set(k, (b.hookEvents.get(k) ?? 0) + v);
  b.toolStarts += local.starts.size; b.toolEnds += local.ends; b.unmatchedEnds += local.unmatched; b.withTests += local.tests;
  if (local.cost) b.withCost++;
  if (!ctx.project && local.used > 0) b.missingProject++;
  buckets.set(version, b);
}

const fmt = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
console.log(`# Transcript parse report\n\n${files.length} files in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
for (const [v, b] of [...buckets].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
  console.log(`## Claude Code ${v}`);
  console.log(`- files ${b.files} (sub-agent ${b.subagentFiles}, with role ${b.subagentsWithRole}); lines ${b.lines}; bad JSON ${b.bad}`);
  console.log(`- records used ${b.used}, ignored ${b.ignored}, unknown: ${fmt(b.unknown)}`);
  console.log(`- events: ${fmt(b.kinds)}`);
  console.log(`- tool calls ${b.toolStarts}, results ${b.toolEnds}, results without a matching call ${b.unmatchedEnds}; Bash results with test counts ${b.withTests}`);
  console.log(`- sessions with cost-state ${b.withCost}; files with no project path ${b.missingProject}`);
  console.log(`- hooks: ${fmt(b.hookEvents)}\n`);
}

// Codex CLI and Copilot CLI (experimental): the same counts, per tool. Names and counts only.
const { listFiles } = await import('../src/core/watch.ts');
const { classifyRollout, codexSessions } = await import('../src/adapters/codex/index.ts');
const { newCodexContext, parseCodexLine } = await import('../src/adapters/codex/parse.ts');
const { classifyEvents, copilotHome } = await import('../src/adapters/copilot/index.ts');
const { newCopilotContext, parseCopilotLine } = await import('../src/adapters/copilot/parse.ts');
const { join } = await import('node:path');

type Parsed = { status: string; type?: string; events: { kind: string }[] };
async function other(label: string, files: { path: string; id: string }[], parser: (id: string) => (line: string) => Parsed) {
  const t = { lines: 0, bad: 0, used: 0, ignored: 0, unknown: new Map<string, number>(), kinds: new Map<string, number>() };
  for (const f of files) {
    const parse = parser(f.id);
    const rl = createInterface({ input: createReadStream(f.path, 'utf8'), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      t.lines++;
      const r = parse(line);
      if (r.status === 'bad') t.bad++;
      else if (r.status === 'used') t.used++;
      else if (r.status === 'ignored') t.ignored++;
      else bump(t.unknown, r.type ?? '(no type)');
      for (const e of r.events) bump(t.kinds, e.kind);
    }
  }
  console.log(`## ${label} (experimental)`);
  if (!files.length) return console.log('- no session files found\n');
  console.log(`- files ${files.length}; lines ${t.lines}; bad JSON ${t.bad}`);
  console.log(`- records used ${t.used}, ignored ${t.ignored}, unknown: ${fmt(t.unknown)}`);
  console.log(`- events: ${fmt(t.kinds)}\n`);
}
const codexRoot = codexSessions();
await other('Codex CLI', (await listFiles(codexRoot, (p) => classifyRollout(codexRoot, p))).map((f) => ({ path: f.path, id: f.fallbackId })), (id) => {
  const ctx = newCodexContext(id);
  return (line) => parseCodexLine(line, ctx);
});
const copilotRoot = join(copilotHome(), 'session-state');
await other('Copilot CLI', (await listFiles(copilotRoot, (p) => classifyEvents(copilotRoot, p))).map((f) => ({ path: f.path, id: f.sessionId })), (id) => {
  const ctx = newCopilotContext(id);
  return (line) => parseCopilotLine(line, ctx);
});
