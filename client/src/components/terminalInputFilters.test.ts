import { describe, it, expect } from 'vitest';
import { isPointerTrackingReport } from './terminalInputFilters';

describe('isPointerTrackingReport', () => {
  it('detects SGR mouse-motion reports (mode 1006) — the bytes seen in the bug', () => {
    // ESC[<35;83;17M = motion (Cb=35), col 83, row 17 — the leaked report that
    // the shell was echoing as "35;83;17M..." nonstop.
    expect(isPointerTrackingReport('\x1b[<35;83;17M')).toBe(true);
    expect(isPointerTrackingReport('\x1b[<35;82;16m')).toBe(true);
    // Wheel events (Cb=64/65)
    expect(isPointerTrackingReport('\x1b[<64;110;20M')).toBe(true);
    expect(isPointerTrackingReport('\x1b[<65;110;20M')).toBe(true);
    // Plain click (Cb=0)
    expect(isPointerTrackingReport('\x1b[<0;1;1M')).toBe(true);
  });

  it('detects urxvt mouse reports (mode 1015)', () => {
    expect(isPointerTrackingReport('\x1b[35;83;17M')).toBe(true);
  });

  it('detects X10 / normal mouse reports (mode 1000)', () => {
    expect(isPointerTrackingReport('\x1b[M\x20\x21\x22')).toBe(true);
  });

  it('does NOT match real keystrokes', () => {
    expect(isPointerTrackingReport('a')).toBe(false);
    expect(isPointerTrackingReport('\r')).toBe(false);
    expect(isPointerTrackingReport('\x03')).toBe(false); // Ctrl-C
    expect(isPointerTrackingReport('ls -la\r')).toBe(false);
  });

  it('does NOT match arrow keys / cursor key sequences', () => {
    expect(isPointerTrackingReport('\x1b[A')).toBe(false);
    expect(isPointerTrackingReport('\x1b[B')).toBe(false);
    expect(isPointerTrackingReport('\x1bOC')).toBe(false);
  });

  it('does NOT match DA/DSR-style query responses', () => {
    expect(isPointerTrackingReport('\x1b[0n')).toBe(false);
    expect(isPointerTrackingReport('\x1b[?1;2c')).toBe(false);
  });

  it('does NOT match a bare prefix without full coordinates', () => {
    expect(isPointerTrackingReport('\x1b[<35;83')).toBe(false);
    expect(isPointerTrackingReport('\x1b[<')).toBe(false);
  });
});
