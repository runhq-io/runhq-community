import { describe, it, expect } from 'vitest';
import { collectTrackedSources, findViolations } from './check-oss-package-isolation.js';

const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj';

describe('published-package isolation (@runhq/server-protocol, -shared, -runtime)', () => {
  it.each([
    ['a static import', "import { x } from '@runhq/server';"],
    ['a dynamic import', "const mod = await import('@runhq/server');"],
    ['export * from', "export * from '@runhq/ui';"],
    ['export { } from', "export { a } from 'stripe';"],
    ['a side-effect import', "import 'dotenv/config';"],
    ['require()', "const x = require('pg');"],
    ['a retired Lite package', "import { createLocalServer } from '@runhq/local-server';"],
  ])('flags a private or unlisted module in %s', (_name, text) => {
    const v = findViolations([{ file: 'packages/protocol/src/a.ts', text }]);
    expect(v).toHaveLength(1);
    expect(v[0].reason).toMatch(/forbidden import/);
  });

  it('passes zod, each other, relative paths and Node built-ins', () => {
    const v = findViolations([
      {
        file: 'packages/runtime/src/c.ts',
        text: [
          "import { z } from 'zod';",
          "import type { Project } from '@runhq/server-protocol';",
          "import { x } from '@runhq/server-shared/sub';",
          "import { y } from './y.js';",
          "import fs from 'node:fs';",
          "import { EventEmitter } from 'events';",
        ].join('\n'),
      },
    ]);
    expect(v).toEqual([]);
  });

  // The regex scanner this replaced read prose as imports: "the value is 0"
  // after the word "from" in a comment, a string union after "import".
  it('reads imports as TypeScript does: comments and strings are not imports', () => {
    const v = findViolations([
      {
        file: 'packages/protocol/src/d.ts',
        text: [
          '/** a different fact from "the value is 0", never shown */',
          '// folder has files but is not a git repo → import "adopt or replace"',
          "export type Kind = 'known' | 'unknown';",
          "const s = \"import x from 'stripe'\";",
        ].join('\n'),
      },
    ]);
    expect(v).toEqual([]);
  });

  // Secret-shaped fixtures are assembled at runtime so this file holds none.
  const DO_TOKEN = ['dop', 'v1', 'abcdef0123456789'].join('_');
  const OPENAI_KEY = ['sk', 'abcdefABCDEF0123456789'].join('-');

  it.each([
    ['a dop_v1 API token', `const t = "${DO_TOKEN}";`],
    ['an OpenAI-style key', `const k = "${OPENAI_KEY}";`],
    ['a PEM private key with key material', `const k = \`-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----\`;`],
  ])('flags %s', (_name, text) => {
    const v = findViolations([{ file: 'packages/shared/src/b.ts', text }]);
    expect(v).toHaveLength(1);
    expect(v[0].reason).toMatch(/secret/);
  });

  it('does not take code that checks for a PEM header for a key', () => {
    const v = findViolations([
      { file: 'packages/protocol/src/k.ts', text: "if (!key.includes('-----BEGIN PRIVATE KEY-----')) throw new Error('no key');" },
    ]);
    expect(v).toEqual([]);
  });

  it('scans markdown for secrets but not for imports', () => {
    expect(findViolations([{ file: 'packages/runtime/README.md', text: "```ts\nimport x from 'anything';\n```" }])).toEqual([]);
    expect(findViolations([{ file: 'packages/runtime/README.md', text: `token: ${DO_TOKEN}` }])).toHaveLength(1);
  });

  it('the tracked published packages pass today', () => {
    const files = collectTrackedSources();
    expect(files.length).toBeGreaterThan(10);
    expect(files.every((f) => /^packages\/(protocol|shared|runtime)\//.test(f.file))).toBe(true);
    expect(findViolations(files)).toEqual([]);
  });
});
