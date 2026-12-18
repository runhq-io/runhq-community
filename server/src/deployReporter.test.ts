import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The Deploy page's test step (scripts/deploy-test.sh → `test:deploy`) keeps
// everything the suite prints. Runs a real nested vitest with the deploy
// reporter over throwaway test files and checks what that output looks like.

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const reporter = join(serverDir, 'vitest.deployReporter.ts');
const vitestCli = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function runSuite(files: Record<string, string>): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), 'deploy-reporter-'));
  roots.push(root);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  // One fd for stdout and stderr, so the two interleave as they do in the
  // deploy PTY (vitest prints errors on stderr, the summary on stdout).
  const logPath = join(root, 'output.log');
  const fd = openSync(logPath, 'w');
  try {
    const r = spawnSync(process.execPath, [
      vitestCli, 'run', '--root', root, '--globals', '--pool=threads',
      `--reporter=${reporter}`, '--silent=true',
    ], { cwd: root, stdio: ['ignore', fd, fd], env: plainEnv(), timeout: 60_000 });
    return { status: r.status, output: readFileSync(logPath, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

function plainEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR; // any value, even 0, forces colour on
  return env;
}

const passing = Array.from({ length: 30 }, (_, i) =>
  `it('passing case ${i}', () => { console.log('chatter from passing case ${i}'); expect(${i}).toBe(${i}); });`,
).join('\n');

describe('vitest.deployReporter', () => {
  it('prints a dot per passing test and a summary, nothing per test, and exits 0', () => {
    const { status, output } = runSuite({ 'a.test.ts': passing });

    expect(status).toBe(0);
    expect(output.match(/·/g)).toHaveLength(30);
    expect(output).not.toContain('passing case');
    expect(output).not.toMatch(/^chatter/m);
    expect(output).toMatch(/Tests\s+30 passed \(30\)/);
    expect(output).not.toContain('Failed (');
    expect(output.trim().split('\n').length).toBeLessThan(15);
  }, 90_000);

  it('prints each failure in full, then names every failure after the summary, and exits non-zero', () => {
    const { status, output } = runSuite({
      'a.test.ts': passing,
      'b.test.ts': [
        "describe('totals', () => {",
        "  it('adds the line items', () => {",
        "    console.log('chatter from the failing case');",
        '    expect({ total: 3 }).toEqual({ total: 4 });',
        '  });',
        '});',
      ].join('\n'),
      'c.test.ts': "import './missing-module.js';\nit('never runs', () => {});\n",
    });

    expect(status).toBe(1);
    // In full: name, assertion with expected-vs-actual, and the file:line frame.
    expect(output).toContain('FAIL  b.test.ts > totals > adds the line items');
    expect(output).toContain('AssertionError: expected { total: 3 } to deeply equal { total: 4 }');
    expect(output).toMatch(/-\s+"total": 4,[\s\S]*\+\s+"total": 3,/);
    expect(output).toContain('❯ b.test.ts:4:26');
    expect(output).toContain('FAIL  c.test.ts');
    // --silent: console output is never printed, even from the failing test
    // (its source line does appear, in the code frame).
    expect(output).not.toMatch(/^chatter/m);
    expect(output).not.toContain('stdout |');

    const summary = output.indexOf('Tests  1 failed | 30 passed');
    const list = output.indexOf('Failed (2):');
    expect(summary).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(summary);
    expect(output.slice(list).trim().split('\n')).toEqual([
      'Failed (2):',
      '  b.test.ts > totals > adds the line items',
      '  c.test.ts (module failed to run)',
    ]);
  }, 90_000);
});
