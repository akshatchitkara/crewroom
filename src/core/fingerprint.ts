// A shell command reduced to what crewroom may keep (owner decision D2, phase 4):
//  - head: the program and its subcommand, e.g. "npm run test" or "git status";
//  - hash: an HMAC of the redacted command, so repeats match on this machine only.
// The command itself is never stored.
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './redact.ts';

let key: Buffer = randomBytes(32);

/** Loads (or creates) the per-install key in crewroom's home folder, readable by this user only. */
export function loadFingerprintKey(home: string): void {
  const file = join(home, 'fingerprint-key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  chmodSync(file, 0o600);
  key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
}

// Programs whose first word after the program is a subcommand worth keeping.
const SUBCOMMANDS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'cargo', 'go', 'make', 'uv', 'poetry', 'docker', 'gh', 'npx', 'bunx', 'dotnet', 'mvn', 'gradle', 'kubectl', 'terraform', 'pip', 'brew', 'deno', 'node', 'python', 'python3']);
// After these subcommands, one more word is kept: "npm run test", "uv run pytest".
const RUNNERS = new Set(['run', 'exec', 'x', 'test', '-m']);
const WORD = /^[A-Za-z0-9._:@/+-]+$/;
const SETUP = /^(cd|pushd|export|source|\.|set)\b/;

/** The same keyed hash for any text (phase 5: prompts in the audit log), so it only matches on this machine. */
export function keyedHash(text: string): string {
  return createHmac('sha256', key).update(text).digest('hex').slice(0, 16);
}

export interface Fingerprint { head: string; hash: string }

export function fingerprint(command: string): Fingerprint | undefined {
  const clean = redact(command).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const hash = createHmac('sha256', key).update(clean).digest('hex').slice(0, 16);
  return { head: commandHead(clean) ?? '(complex command)', hash };
}

export function commandHead(command: string): string | undefined {
  // The first part that is not setup: "cd app && npm test" -> "npm test".
  const part = command.split(/&&|\|\||;|\|/).map((p) => p.trim()).find((p) => p && !SETUP.test(p));
  if (!part) return undefined;
  const words = part.split(' ').filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)); // drop FOO=bar prefixes
  if (!words.length || !WORD.test(words[0])) return undefined;
  const program = words[0].split('/').pop()!;
  const out = [program];
  if (SUBCOMMANDS.has(program) || program === 'sudo') {
    const rest = words.slice(1);
    const i = rest.findIndex((w) => !w.startsWith('-') || w === '-m' || w === '-c' || w === '-e');
    if (i >= 0 && WORD.test(rest[i])) {
      out.push(rest[i]);
      const next = rest[i + 1];
      if ((RUNNERS.has(rest[i]) || program === 'sudo') && next && WORD.test(next) && !next.startsWith('-')) out.push(next);
    }
  }
  return out.join(' ').slice(0, 60);
}

// Never suggested, whatever follows (plan section 5).
const NEVER_PROGRAMS = new Set(['rm', 'mv', 'cp', 'dd', 'chmod', 'chown', 'sudo', 'su', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'kill', 'pkill', 'killall', 'eval', 'exec', 'sh', 'bash', 'zsh', 'fish', 'xargs', 'env', 'nohup', 'open', 'osascript']);
const NEVER_HEADS = [/^git (push|reset|clean|checkout|rebase|branch|tag|remote|config|commit|merge|restore|stash|switch|rm|filter-branch|gc)\b/, /^npm (publish|unpublish|login|adduser|token|owner|access|deprecate|exec)\b/, /^(pnpm|yarn|bun) (publish|exec|dlx)\b/, /^docker (run|exec|rm|rmi|system|push|login)\b/, /^gh (repo|release|auth|secret|api|pr merge|workflow)\b/, /^kubectl (delete|apply|exec|edit|patch|replace|scale)\b/, /^terraform (apply|destroy|import)\b/, /^(node|python|python3) (-e|-c)\b/, /^(npx|bunx) /, /^brew (uninstall|remove)\b/];
// Single-purpose programs that may be allowed without a subcommand.
const SINGLE = new Set(['pytest', 'tsc', 'eslint', 'prettier', 'jest', 'vitest', 'mypy', 'ruff', 'black', 'rspec', 'phpunit', 'ls', 'pwd', 'wc', 'tree', 'which', 'du', 'df']);

/** The narrow allow rule for a command head, or undefined when none may be suggested. */
export function allowRuleFor(head: string): string | undefined {
  const words = head.split(' ');
  if (!words[0] || NEVER_PROGRAMS.has(words[0])) return undefined;
  if (NEVER_HEADS.some((re) => re.test(head))) return undefined;
  if (words.length < 2 && !SINGLE.has(words[0])) return undefined;
  if (!words.every((w) => WORD.test(w))) return undefined;
  return `Bash(${head} *)`;
}

/** Whether a rule typed by the user is one crewroom will write: exactly what allowRuleFor would suggest. */
export function isNarrowRule(rule: string): boolean {
  const m = rule.match(/^Bash\((.+) \*\)$/);
  return !!m && allowRuleFor(m[1]) === rule;
}
