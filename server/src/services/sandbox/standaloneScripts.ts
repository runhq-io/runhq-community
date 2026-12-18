/**
 * Scripts that run INSIDE a sandbox (or as a coder CLI's hook) by themselves:
 * each is a single dependency-free ES module, bound into the sandbox as one
 * file. Built output is `<name>.mjs`; running from source (vitest, tsx) the
 * `.mts` itself is used — Node strips its types.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIRS: Record<StandaloneScript, string> = {
  netBridge: '../sandbox/standalone',
  claudeGateHook: '../agentSafety/standalone',
};

export type StandaloneScript = 'netBridge' | 'claudeGateHook';

/** Absolute path of a standalone script, built or source. */
export function standaloneScript(name: StandaloneScript): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, DIRS[name]);
  for (const ext of ['.mjs', '.mts']) {
    const p = path.join(dir, `${name}${ext}`);
    if (fs.existsSync(p)) return fs.realpathSync(p);
  }
  throw new Error(`standalone script ${name} not found in ${dir}`);
}
