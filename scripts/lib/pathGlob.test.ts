import { describe, expect, it } from 'vitest';
import { assertValidGlob, matchesAny, matchesGlob } from './pathGlob.mjs';

describe('pathGlob', () => {
  it.each([
    ['server/src/**', 'server/src/a.ts', true],
    ['server/src/**', 'server/src/deep/er/a.ts', true],
    ['server/src/**', 'server/srcx/a.ts', false],
    ['server/src/**', 'server/src', false],
    ['**/ee/**', 'server/src/ee/x.ts', true],
    ['**/ee/**', 'ee/x.ts', true],
    ['**/ee/**', 'server/src/free/x.ts', false],
    ['a/**/b.ts', 'a/b.ts', true],
    ['a/**/b.ts', 'a/x/y/b.ts', true],
    ['*.md', 'README.md', true],
    ['*.md', 'docs/README.md', false],
    ['**/*.pem', 'x/y/key.pem', true],
    ['server/src/services/*MirrorPush*', 'server/src/services/AdminMirrorPush.test.ts', true],
    ['server/src/services/*MirrorPush*', 'server/src/services/sub/AdminMirrorPush.ts', false],
    ['client/src/pages/{home,tests}/**', 'client/src/pages/tests/a.tsx', true],
    ['client/src/pages/{home,tests}/**', 'client/src/pages/homeX/a.tsx', false],
    ['server/src/http/routes/{cron-fire,widget-*}*', 'server/src/http/routes/widget-chat-turn.ts', true],
    ['scripts/lib/{a,b}.mjs', 'scripts/lib/b.mjs', true],
    ['file?.ts', 'file1.ts', true],
    ['file?.ts', 'file/.ts', false],
    ['.github/**', '.github/workflows/ci.yml', true],
    ['a.b', 'axb', false],
  ])('%s vs %s → %s', (glob, path, want) => {
    expect(matchesGlob(path, glob)).toBe(want);
  });

  it.each(['/abs/**', './rel', 'a/../b', 'a\\b', 'a**/b', 'a/{b,{c}}', 'a/[ab]', 'a/{b', ''])('rejects %j', (g) => {
    expect(() => assertValidGlob(g)).toThrow();
  });

  it('matchesAny', () => {
    expect(matchesAny('x/y.ts', ['a/**', 'x/*.ts'])).toBe(true);
    expect(matchesAny('x/y.ts', [])).toBe(false);
  });
});
