#!/usr/bin/env node
// A stand-in for TokenEconomizer's `te` in tests. Only `--cwd <dir> status --json` is answered;
// anything else (a write command) exits 3, so a test fails if crewroom ever runs one.
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_TE_LOG) appendFileSync(process.env.FAKE_TE_LOG, JSON.stringify(args) + '\n');
if (!(args.length === 4 && args[0] === '--cwd' && args[2] === 'status' && args[3] === '--json')) process.exit(3);
console.log(JSON.stringify({
  repo: 'demo', repo_root: args[1], identified_by: 'path', host: 'claude',
  config: { enabled: true, microskills: 'off', toolprune: 'propose', loopguard: 'nudge', paid_model: 'secret-should-not-appear' },
  warnings: ['catalog is stale'], session_note: null,
  microskills: { profile: 'off', injected_lines: 0, sessions_folded: 0 },
  toolprune: { mode: 'propose', sessions: 6, prompts: 40, proposal: ['CronCreate', 'NotebookEdit'], applied: [] },
  loopguard: { mode: 'nudge', envelope: 8.5, ended_green_turns: 30 },
  ledger: { sessions: 6, overhead_frac: 0.012, nudges: 1 },
}));
