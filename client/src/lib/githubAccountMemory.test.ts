// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { loadLastInstallationId, saveLastInstallationId } from './githubAccountMemory';

describe('githubAccountMemory', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('round-trips the last installation id', () => {
    saveLastInstallationId('http://server-a', 42);
    expect(loadLastInstallationId('http://server-a')).toBe(42);
  });

  it('scopes memory per server', () => {
    saveLastInstallationId('http://server-a', 42);
    saveLastInstallationId('http://server-b', 7);
    expect(loadLastInstallationId('http://server-a')).toBe(42);
    expect(loadLastInstallationId('http://server-b')).toBe(7);
  });

  it('returns null when nothing is stored', () => {
    expect(loadLastInstallationId('http://server-a')).toBeNull();
  });

  it('returns null for a null server key', () => {
    expect(loadLastInstallationId(null)).toBeNull();
  });

  it('ignores junk stored values', () => {
    window.localStorage.setItem('runhq.github.lastInstallationId:http://server-a', 'not-a-number');
    expect(loadLastInstallationId('http://server-a')).toBeNull();
    window.localStorage.setItem('runhq.github.lastInstallationId:http://server-a', '-5');
    expect(loadLastInstallationId('http://server-a')).toBeNull();
  });

  it('refuses to save invalid ids or null server keys', () => {
    saveLastInstallationId(null, 42);
    saveLastInstallationId('http://server-a', 0);
    saveLastInstallationId('http://server-a', NaN);
    expect(window.localStorage.length).toBe(0);
  });
});
