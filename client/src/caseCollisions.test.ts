/**
 * macOS and Windows resolve imports case-insensitively: `./dashboard/SdkStatus`
 * there can load `sdkStatus.ts` instead of `SdkStatus.tsx`, and the desktop
 * build broke on exactly that while Linux CI stayed green. No two modules in the
 * client (or the UI package it bundles) may differ only by case.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const MODULE = /\.(ts|tsx|js|jsx|mjs)$/;

function moduleNames(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) moduleNames(p, out);
    else if (MODULE.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name)) out.push(p.replace(MODULE, ''));
  }
  return out;
}

describe('module names', () => {
  it('no two modules differ only by letter case', () => {
    const roots = [path.resolve(__dirname), path.resolve(__dirname, '../../packages/ui/src')];
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const name of roots.flatMap((r) => moduleNames(r))) {
      const key = name.toLowerCase();
      const other = seen.get(key);
      if (other && other !== name) clashes.push(`${other} <-> ${name}`);
      seen.set(key, name);
    }
    expect(clashes).toEqual([]);
  });
});
