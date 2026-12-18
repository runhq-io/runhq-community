import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createWebPlatform } from './web';

beforeEach(() => {
  // jsdom-style globals
  (globalThis as any).localStorage = {
    _store: new Map<string, string>(),
    getItem(k: string) { return this._store.get(k) ?? null; },
    setItem(k: string, v: string) { this._store.set(k, v); },
    removeItem(k: string) { this._store.delete(k); },
  };
  (globalThis as any).window = { location: { href: 'http://a/b', origin: 'http://a' }, open: vi.fn() };
});

describe('createWebPlatform', () => {
  it('storage.get returns value from localStorage', async () => {
    (globalThis as any).localStorage.setItem('k', 'v');
    const p = createWebPlatform({ apiUrl: 'a', consoleUrl: 'c', isDev: false });
    expect(await p.storage.get('k')).toBe('v');
  });

  it('storage.set writes to localStorage', async () => {
    const p = createWebPlatform({ apiUrl: 'a', consoleUrl: 'c', isDev: false });
    await p.storage.set('k2', 'v2');
    expect((globalThis as any).localStorage.getItem('k2')).toBe('v2');
  });

  it('navigator.open delegates to window.open', async () => {
    const p = createWebPlatform({ apiUrl: 'a', consoleUrl: 'c', isDev: false });
    await p.navigator.open('http://x');
    expect((globalThis as any).window.open).toHaveBeenCalledWith('http://x');
  });

  it('env passthrough', () => {
    const p = createWebPlatform({ apiUrl: 'A', consoleUrl: 'C', isDev: true });
    expect(p.env).toEqual({ apiUrl: 'A', consoleUrl: 'C', isDev: true });
  });
});
