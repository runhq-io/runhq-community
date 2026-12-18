import { describe, it, expect } from 'vitest';
import { nextTerminalId } from './nextTerminalId.js';

describe('nextTerminalId', () => {
  it('returns terminal_1 for an empty workflow', () => {
    expect(nextTerminalId([])).toBe('terminal_1');
  });

  it('returns terminal_1 when only custom-named terminals exist', () => {
    expect(nextTerminalId(['server', 'tests'])).toBe('terminal_1');
  });

  it('returns terminal_2 when terminal_1 is taken', () => {
    expect(nextTerminalId(['terminal_1'])).toBe('terminal_2');
  });

  it('fills the smallest gap', () => {
    expect(nextTerminalId(['terminal_1', 'terminal_3'])).toBe('terminal_2');
  });

  it('ignores non-numeric suffixes (terminal_foo does not count)', () => {
    expect(nextTerminalId(['terminal_foo', 'terminal_1'])).toBe('terminal_2');
  });

  it('does not match terminal_01 (no leading zeros)', () => {
    expect(nextTerminalId(['terminal_01'])).toBe('terminal_1');
  });

  it('handles undefined entries in the input array', () => {
    expect(nextTerminalId([undefined, 'terminal_1', undefined])).toBe('terminal_2');
  });
});
