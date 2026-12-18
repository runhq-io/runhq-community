import { describe, expect, it } from 'vitest';
import { isServerOnline } from './serverSwitcher';

describe('isServerOnline', () => {
  it('a running machine and a machine-less online server are up — `running` is what the API lists', () => {
    expect(isServerOnline('running')).toBe(true);
    expect(isServerOnline('online')).toBe(true);
  });

  it('anything else is not', () => {
    for (const s of ['suspended', 'stopped', 'starting', 'offline', 'unknown', '', null, undefined]) {
      expect(isServerOnline(s)).toBe(false);
    }
  });
});
