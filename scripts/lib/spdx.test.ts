import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { checkLicense, compilePolicy, evaluate, parseSpdx } from './spdx.mjs';

const policy = compilePolicy(JSON.parse(readFileSync(new URL('./licensePolicy.json', import.meta.url), 'utf8')));

describe('SPDX expressions', () => {
  it('parses precedence WITH > AND > OR and parentheses', () => {
    expect(parseSpdx('MIT OR Apache-2.0 AND BSD-3-Clause')).toEqual({
      or: [{ license: 'MIT', plus: false }, { and: [{ license: 'Apache-2.0', plus: false }, { license: 'BSD-3-Clause', plus: false }] }],
    });
    expect(parseSpdx('(MIT OR ISC) AND Apache-2.0 WITH LLVM-exception')).toEqual({
      and: [{ or: [{ license: 'MIT', plus: false }, { license: 'ISC', plus: false }] }, { with: [{ license: 'Apache-2.0', plus: false }, 'LLVM-exception'] }],
    });
    expect(parseSpdx('GPL-2.0+')).toEqual({ license: 'GPL-2.0', plus: true });
    expect(parseSpdx('mit or isc')).toEqual({ or: [{ license: 'mit', plus: false }, { license: 'isc', plus: false }] });
  });

  it.each(['', 'MIT OR', '(MIT', 'MIT)', 'AND MIT', 'MIT WITH', 'Apache 2.0'])('rejects %j', (e) => {
    expect(() => parseSpdx(e)).toThrow();
  });

  it.each([
    ['MIT', 'allowed'],
    ['(BSD-3-Clause OR GPL-2.0)', 'allowed'],
    ['GPL-2.0-only', 'denied'],
    ['GPL-2.0', 'denied'],
    ['GPL-2.0+', 'allowed'],
    ['SSPL-1.0 OR MIT', 'allowed'],
    ['SSPL-1.0 AND MIT', 'denied'],
    ['MIT AND OFL-1.1', 'unknown'],
    ['Beerware', 'unknown'],
    ['Apache-2.0 WITH LLVM-exception', 'allowed'],
    ['Apache-2.0 WITH Made-Up-exception', 'unknown'],
    ['BUSL-1.1', 'denied'],
  ])('%s is %s', (expr, verdict) => {
    expect(evaluate(parseSpdx(expr), policy)).toBe(verdict);
  });

  it('applies whole-string aliases and reviewed overrides pinned to the declared string', () => {
    expect(checkLicense('x', '1.0.0', 'Apache 2.0', policy).verdict).toBe('allowed');
    expect(checkLicense('khroma', '2.1.0', 'Unknown', policy).verdict).toBe('allowed');
    expect(checkLicense('khroma', '2.1.0', 'GPL-2.0-only', policy).verdict).toBe('unknown');
    expect(checkLicense('khroma', '2.2.0', 'Unknown', policy).verdict).toBe('unknown');
    expect(checkLicense('x', '1.0.0', '', policy).verdict).toBe('unknown');
  });

  it('refuses a policy that both allows and denies a licence', () => {
    expect(() => compilePolicy({ allowed: ['MIT'], denied: ['MIT'], exceptions: [] })).toThrow(/both/);
  });
});
