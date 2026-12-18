import { describe, it, expect } from 'vitest';
import { KEY_BYTES, ctrlByte } from './terminalKeys';

describe('KEY_BYTES', () => {
  it('maps logical keys to terminal byte sequences', () => {
    expect(KEY_BYTES.enter).toBe('\r');
    expect(KEY_BYTES.esc).toBe('\x1b');
    expect(KEY_BYTES.tab).toBe('\t');
    expect(KEY_BYTES.up).toBe('\x1b[A');
    expect(KEY_BYTES.down).toBe('\x1b[B');
    expect(KEY_BYTES.right).toBe('\x1b[C');
    expect(KEY_BYTES.left).toBe('\x1b[D');
    expect(KEY_BYTES.ctrlC).toBe('\x03');
    expect(KEY_BYTES.ctrlD).toBe('\x04');
  });
});

describe('ctrlByte', () => {
  it('maps letters to control bytes (case-insensitive)', () => {
    expect(ctrlByte('c')).toBe('\x03');
    expect(ctrlByte('C')).toBe('\x03');
    expect(ctrlByte('a')).toBe('\x01');
    expect(ctrlByte('z')).toBe('\x1a');
  });

  it('maps the @-row symbols that have control codes', () => {
    expect(ctrlByte('[')).toBe('\x1b'); // Ctrl-[ == Esc
    expect(ctrlByte('@')).toBe('\x00'); // Ctrl-@ == NUL
  });

  it('returns the char unchanged when it has no control representation', () => {
    expect(ctrlByte('1')).toBe('1');
    expect(ctrlByte('ünïcode')).toBe('ünïcode');
    expect(ctrlByte('')).toBe('');
  });
});
