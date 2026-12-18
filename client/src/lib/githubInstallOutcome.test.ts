// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { publishInstallOutcome, readInstallOutcome, clearInstallOutcome } from './githubInstallOutcome';

describe('githubInstallOutcome', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('round-trips an outcome published after the reader started watching', () => {
    const since = Date.now();
    publishInstallOutcome('pending');
    expect(readInstallOutcome(since)).toBe('pending');
  });

  it('ignores an outcome published before the reader started watching', () => {
    publishInstallOutcome('error');
    // A popup opened a tick later must not inherit the previous attempt's verdict.
    expect(readInstallOutcome(Date.now() + 1)).toBeNull();
  });

  it('reports nothing when no outcome was published', () => {
    expect(readInstallOutcome(0)).toBeNull();
  });

  it('ignores a cleared outcome', () => {
    publishInstallOutcome('installed');
    clearInstallOutcome();
    expect(readInstallOutcome(0)).toBeNull();
  });

  it('ignores a corrupt or foreign value rather than throwing', () => {
    window.localStorage.setItem('runhq.github.installOutcome', 'not json');
    expect(readInstallOutcome(0)).toBeNull();
    window.localStorage.setItem('runhq.github.installOutcome', JSON.stringify({ outcome: 'bogus', at: Date.now() }));
    expect(readInstallOutcome(0)).toBeNull();
  });
});
