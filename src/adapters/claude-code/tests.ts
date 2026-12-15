// Pull pass/fail counts out of common test runner summaries. Output is read
// only to count; it is never stored.

const PATTERNS: { passed: RegExp; failed: RegExp }[] = [
  // Vitest: "Tests  12 passed | 1 failed (13)"  Jest: "Tests: 1 failed, 12 passed, 13 total"
  { passed: /Tests?:?\s+(?:[^\n]*?)(\d+) passed/i, failed: /Tests?:?\s+(?:[^\n]*?)(\d+) failed/i },
  // node:test: "# pass 12" / "# fail 1"
  { passed: /^# pass (\d+)/m, failed: /^# fail (\d+)/m },
  // Playwright: "12 passed (3.1s)" / "1 failed"
  { passed: /^\s*(\d+) passed\b/m, failed: /^\s*(\d+) failed\b/m },
  // pytest: "== 12 passed, 1 failed in 0.5s =="
  { passed: /=+ .*?(\d+) passed/, failed: /=+ .*?(\d+) failed/ },
];

export function parseTestCounts(output: string): { passed: number; failed: number } | undefined {
  if (!output) return undefined;
  for (const p of PATTERNS) {
    const passed = output.match(p.passed);
    const failed = output.match(p.failed);
    if (passed || failed) return { passed: passed ? Number(passed[1]) : 0, failed: failed ? Number(failed[1]) : 0 };
  }
  return undefined;
}

/** Only commands that run tests, or read a saved test log, count. */
export function looksLikeTestRun(command: string): boolean {
  return /\b(test|tests|vitest|jest|mocha|pytest|playwright|e2e|verify|go test|cargo test|rspec|phpunit|tap)\b/i.test(command);
}
