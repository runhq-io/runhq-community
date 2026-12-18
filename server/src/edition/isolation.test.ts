/**
 * The edition boundary, in `pnpm test`: RunHQ Community (main.community.ts)
 * must reach no file under `ee/` and no cloud module, and nothing outside
 * `ee/` but the cloud entry point may import `ee/`. Runs the same gate as `pnpm check-edition-isolation`
 * (scripts/check-edition-isolation.ts, whose own tests cover each rule on
 * synthetic trees) — as a process, since the script lives outside this
 * package's sources.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const GATE = path.join(REPO_ROOT, 'scripts/check-edition-isolation.ts');
const TSX = path.join(REPO_ROOT, 'node_modules/.bin/tsx');

interface GateResult {
  reachable: number;
  violations: Array<{ rule: string; file: string; detail: string; chain?: string[] }>;
}

function runGate(root: string): { status: number; result: GateResult } {
  try {
    const out = execFileSync(TSX, [GATE, '--json', '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, result: JSON.parse(out) as GateResult };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    if (typeof e.status !== 'number' || !e.stdout) throw err;
    return { status: e.status, result: JSON.parse(e.stdout) as GateResult };
  }
}

describe('edition isolation', () => {
  it('RunHQ Community reaches no ee/ file and no cloud module', () => {
    const { status, result } = runGate(REPO_ROOT);
    const report = result.violations.map((v) => `[${v.rule}] ${v.file}: ${v.detail}`);
    expect(report).toEqual([]);
    expect(status).toBe(0);
  }, 60_000);

  it('the gate fails a tree where Community reaches ee/', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'edition-gate-'));
    try {
      const write = (rel: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), text);
      };
      write('server/src/main.community.ts', "import { startServer } from './server.js';\n");
      write('server/src/server.ts', "import { CloudThing } from './ee/cloudThing.js';\nexport function startServer() {}\n");
      write('server/src/ee/cloudThing.ts', 'export class CloudThing {}\n');
      const { status, result } = runGate(root);
      expect(status).toBe(1);
      expect(result.violations.map((v) => `${v.rule} ${v.file}`)).toEqual([
        'ee-reachable server/src/ee/cloudThing.ts',
        'imports-ee server/src/server.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
