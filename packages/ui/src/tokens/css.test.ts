import { describe, it, expect } from 'vitest';
import { tokensAsCss } from './css';
import { colors } from './colors';

describe('tokensAsCss', () => {
  it('emits a :root block', () => {
    const css = tokensAsCss();
    expect(css.startsWith(':root {')).toBe(true);
    expect(css.endsWith('}')).toBe(true);
  });

  it('every line inside the block is a --var: value; declaration', () => {
    const css = tokensAsCss();
    const inner = css.split('\n').slice(1, -1);
    expect(inner.length).toBeGreaterThan(0);
    for (const line of inner) {
      expect(line).toMatch(/^\s*--[\w-]+:\s+.+;$/);
    }
  });

  it('emits one declaration per color token', () => {
    const css = tokensAsCss();
    const inner = css.split('\n').slice(1, -1);
    expect(inner.length).toBe(Object.keys(colors).length);
  });

  it('includes the known core tokens from client/src/index.css', () => {
    const css = tokensAsCss();
    // These names + values must match the existing :root block in
    // client/src/index.css verbatim — see css.ts invariant.
    expect(css).toContain('--background: #0f172a;');
    expect(css).toContain('--foreground: #f8fafc;');
    expect(css).toContain('--card: #1e293b;');
    expect(css).toContain('--card-foreground: #f8fafc;');
    expect(css).toContain('--border: #334155;');
    expect(css).toContain('--primary: #3b82f6;');
    expect(css).toContain('--primary-foreground: #ffffff;');
    expect(css).toContain('--secondary: #475569;');
    expect(css).toContain('--secondary-foreground: #f8fafc;');
    expect(css).toContain('--accent: #0ea5e9;');
    expect(css).toContain('--accent-foreground: #ffffff;');
    expect(css).toContain('--muted: #64748b;');
    expect(css).toContain('--text-muted: #94a3b8;');
    expect(css).toContain('--success: #22c55e;');
    expect(css).toContain('--warning: #f59e0b;');
    expect(css).toContain('--error: #ef4444;');
  });

  it('is deterministic (byte-stable across calls)', () => {
    expect(tokensAsCss()).toBe(tokensAsCss());
  });
});
