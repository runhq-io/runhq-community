import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkEditionIsolation, formatResult, type Violation } from './check-edition-isolation.js';

/** A synthetic repository with the server layout the gate checks. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'edition-isolation-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const rulesOf = (violations: Violation[]) => violations.map((v) => `${v.rule} ${v.file}`);

const CLEAN = {
  'server/src/main.community.ts': "import { startServer } from './server.js';\nimport { createCommunityEdition } from './edition/community/index.js';\n",
  'server/src/server.ts': "import type { ServerEdition } from './edition/serverEdition.js';\nexport function startServer() {}\n",
  'server/src/edition/serverEdition.ts': "export interface ServerEdition {}\n",
  'server/src/edition/community/index.ts': "import type { ServerEdition } from '../serverEdition.js';\nexport function createCommunityEdition() {}\n",
  'server/src/index.ts': "import { startServer } from './server.js';\nimport { createCloudEdition } from './ee/cloudEdition.js';\n",
  'server/src/ee/cloudEdition.ts': "import type { ServerEdition } from '../edition/serverEdition.js';\nimport { BrowserKit } from '@runhq/browser-kit';\nexport function createCloudEdition() {}\n",
};

describe('edition isolation gate', () => {
  it('passes a tree whose Community graph reaches no private code (the cloud entry and ee/ may)', () => {
    const result = checkEditionIsolation(tree(CLEAN));
    expect(result.violations).toEqual([]);
    expect(result.reachable).toBe(4);
    expect(formatResult(result)).toMatch(/^Edition isolation OK/);
  });

  it.each([
    ['a static import', "import { x } from './ee/x.js';"],
    ['a type-only import', "import type { X } from './ee/x.js';"],
    ['an import type in a type position', "let v: import('./ee/x.js').X;"],
    ['a dynamic import', "const m = await import('./ee/x.js');"],
    ['a re-export', "export { x } from './ee/x.js';"],
    ['require()', "const m = require('./ee/x.js');"],
    ['an extensionless directory import', "import { x } from './ee';"],
  ])('fails when ee/ is reachable through %s, naming the chain', (_how, line) => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': `${line}\nexport function startServer() {}\n`,
      'server/src/ee/x.ts': 'export const x = 1; export type X = number;\n',
      'server/src/ee/index.ts': "export * from './x.js';\n",
    });
    const result = checkEditionIsolation(root);
    expect(result.violations.some((v) => v.rule === 'ee-reachable')).toBe(true);
    const reach = result.violations.find((v) => v.rule === 'ee-reachable')!;
    expect(reach.chain?.[0]).toBe('server/src/main.community.ts');
    expect(reach.chain).toContain('server/src/server.ts');
    // The shared file importing ee/ is also a violation in its own right.
    expect(rulesOf(result.violations)).toContain('imports-ee server/src/server.ts');
  });

  it('fails when a private module that has not moved under ee/ yet is reachable', () => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': "import { CanonicalTaskApiClient } from './services/CanonicalTaskApiClient.js';\n",
      'server/src/services/CanonicalTaskApiClient.ts': 'export class CanonicalTaskApiClient {}\n',
    });
    expect(rulesOf(checkEditionIsolation(root).violations)).toEqual([
      'private-source server/src/services/CanonicalTaskApiClient.ts',
    ]);
  });

  it('fails when a reachable file imports a cloud-only package (or a subpath of one)', () => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': "import { x } from '@runhq/browser-kit/cdp';\n",
    });
    expect(rulesOf(checkEditionIsolation(root).violations)).toEqual(['private-package server/src/server.ts']);
  });

  it('fails when a reachable file imports error monitoring (Community has no telemetry)', () => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': "import * as Sentry from '@sentry/node';\n",
    });
    expect(rulesOf(checkEditionIsolation(root).violations)).toEqual(['private-package server/src/server.ts']);
  });

  it('fails on a dynamic import it cannot follow', () => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': "const name = './ee/x.js';\nexport const load = () => import(name);\n",
    });
    expect(rulesOf(checkEditionIsolation(root).violations)).toEqual(['opaque-dynamic-import server/src/server.ts']);
  });

  it('fails when any shared file — reachable or not, tests included — imports ee/; only index.ts may', () => {
    const root = tree({
      ...CLEAN,
      'server/src/services/unreached.ts': "import { createCloudEdition } from '../ee/cloudEdition.js';\n",
      'server/src/services/unreached.test.ts': "vi.mock('../ee/cloudEdition.js');\nimport '../ee/cloudEdition.js';\n",
      'server/src/ee/cloudEdition.test.ts': "import { createCloudEdition } from './cloudEdition.js';\n",
    });
    expect(rulesOf(checkEditionIsolation(root).violations)).toEqual([
      'imports-ee server/src/services/unreached.test.ts',
      'imports-ee server/src/services/unreached.ts',
    ]);
  });

  it('ignores ee/ mentioned in comments and strings', () => {
    const root = tree({
      ...CLEAN,
      'server/src/server.ts': "// import { x } from './ee/x.js';\nconst doc = \"see './ee/x.js'\";\nexport function startServer() {}\n",
      'server/src/ee/x.ts': 'export const x = 1;\n',
    });
    expect(checkEditionIsolation(root).violations).toEqual([]);
  });
});
