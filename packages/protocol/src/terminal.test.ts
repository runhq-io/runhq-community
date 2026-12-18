import { describe, it, expect } from 'vitest';
import {
  CHAT_TERMINAL_LABEL,
  NUMBERED_TERMINAL_LABEL_RE,
  TERMINAL_TITLE_MAX_LENGTH,
  isReservedChatTerminalLabel,
  normalizeTerminalTitle,
  terminalDisplayLabel,
} from './terminal.js';

describe('CHAT_TERMINAL_LABEL', () => {
  it('is the reserved sentinel and is not the workflow Terminal node default', () => {
    expect(CHAT_TERMINAL_LABEL).toBe('terminal_chat');
    // Must never equal `terminal_1` — that collision is the exact footgun the
    // separate label exists to prevent.
    expect(CHAT_TERMINAL_LABEL).not.toBe('terminal_1');
    expect(NUMBERED_TERMINAL_LABEL_RE.test(CHAT_TERMINAL_LABEL)).toBe(false);
  });
});

describe('NUMBERED_TERMINAL_LABEL_RE', () => {
  it('matches auto-numbered labels and captures the number', () => {
    expect('terminal_1'.match(NUMBERED_TERMINAL_LABEL_RE)?.[1]).toBe('1');
    expect('terminal_42'.match(NUMBERED_TERMINAL_LABEL_RE)?.[1]).toBe('42');
  });

  it('does not match the chat sentinel, zero-padded, or custom labels', () => {
    expect(NUMBERED_TERMINAL_LABEL_RE.test('terminal_chat')).toBe(false);
    expect(NUMBERED_TERMINAL_LABEL_RE.test('terminal_0')).toBe(false);
    expect(NUMBERED_TERMINAL_LABEL_RE.test('terminal_01')).toBe(false);
    expect(NUMBERED_TERMINAL_LABEL_RE.test('terminal_server')).toBe(false);
    expect(NUMBERED_TERMINAL_LABEL_RE.test('server')).toBe(false);
  });
});

describe('isReservedChatTerminalLabel', () => {
  it('recognizes only the reserved chat-terminal sentinel', () => {
    expect(isReservedChatTerminalLabel('terminal_chat')).toBe(true);
    expect(isReservedChatTerminalLabel('terminal_1')).toBe(false);
    expect(isReservedChatTerminalLabel(undefined)).toBe(false);
  });
});

describe('terminalDisplayLabel', () => {
  it('prettifies the chat sentinel to a plain "Terminal"', () => {
    expect(terminalDisplayLabel(CHAT_TERMINAL_LABEL)).toBe('Terminal');
    expect(terminalDisplayLabel('terminal_chat')).toBe('Terminal');
  });

  it('prettifies auto-numbered labels to "Terminal <n>"', () => {
    expect(terminalDisplayLabel('terminal_1')).toBe('Terminal 1');
    expect(terminalDisplayLabel('terminal_2')).toBe('Terminal 2');
    expect(terminalDisplayLabel('terminal_17')).toBe('Terminal 17');
  });

  it('passes genuine user/workflow custom labels through unchanged', () => {
    expect(terminalDisplayLabel('server')).toBe('server');
    expect(terminalDisplayLabel('tests')).toBe('tests');
    expect(terminalDisplayLabel('build-shell')).toBe('build-shell');
    // a non-canonical terminal_* string is a deliberate id, not auto-numbered
    expect(terminalDisplayLabel('terminal_0')).toBe('terminal_0');
    expect(terminalDisplayLabel('terminal_dev')).toBe('terminal_dev');
  });

  it('falls back to "Terminal" for empty/missing labels', () => {
    expect(terminalDisplayLabel(undefined)).toBe('Terminal');
    expect(terminalDisplayLabel(null)).toBe('Terminal');
    expect(terminalDisplayLabel('')).toBe('Terminal');
  });
});

describe('normalizeTerminalTitle', () => {
  it('trims and collapses whitespace', () => {
    expect(normalizeTerminalTitle('  api   server ')).toBe('api server');
  });

  it('turns control characters into spaces so a name cannot carry escapes or newlines', () => {
    expect(normalizeTerminalTitle('dev\nserver\x1b[31m')).toBe('dev server [31m');
  });

  it('treats blank, whitespace-only and non-string input as no name', () => {
    expect(normalizeTerminalTitle('')).toBeNull();
    expect(normalizeTerminalTitle('   \t ')).toBeNull();
    expect(normalizeTerminalTitle(null)).toBeNull();
    expect(normalizeTerminalTitle(undefined)).toBeNull();
    expect(normalizeTerminalTitle(42)).toBeNull();
  });

  it('caps the name at the maximum length in code points', () => {
    const long = '🚀'.repeat(TERMINAL_TITLE_MAX_LENGTH + 10);
    expect(Array.from(normalizeTerminalTitle(long)!)).toHaveLength(TERMINAL_TITLE_MAX_LENGTH);
  });
});
