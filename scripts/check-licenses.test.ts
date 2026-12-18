import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { checkAll, packagesFromPnpm } from './check-licenses.mjs';
import { compilePolicy } from './lib/spdx.mjs';

const policy = compilePolicy(JSON.parse(readFileSync(new URL('./lib/licensePolicy.json', import.meta.url), 'utf8')));

describe('check-licenses', () => {
  it('flattens pnpm licenses JSON and reports only non-allowed packages', () => {
    const pnpm = {
      MIT: [{ name: 'a', versions: ['1.0.0', '1.1.0'], license: 'MIT' }],
      'GPL-2.0-only': [{ name: 'b', versions: ['2.0.0'], license: 'GPL-2.0-only' }],
      Unknown: [{ name: 'c', versions: ['0.1.0'], license: 'Unknown' }],
    };
    const rows = packagesFromPnpm(pnpm);
    expect(rows).toHaveLength(4);
    const v = checkAll(rows, policy);
    expect(v.map((x) => `${x.name}@${x.version}:${x.verdict}`)).toEqual(['b@2.0.0:denied', 'c@0.1.0:unknown']);
  });
});
