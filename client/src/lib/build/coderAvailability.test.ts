/**
 * Which coder a one-click agent job goes to. The case that matters is the
 * regression: Claude Code preferred (the default) but signed out, Codex
 * signed in — the job must go to Codex, not wait on "Sign in to Claude".
 */
import { describe, it, expect } from 'vitest';
import { chooseCoder, uniformAvailability, type CoderAvailability } from './coderAvailability';
import { signInFromResult } from './useCoderAvailability';

const avail = (claude: CoderAvailability['claude-code'], codex: CoderAvailability['codex']): CoderAvailability => ({ 'claude-code': claude, codex });

describe('chooseCoder', () => {
  it('keeps the preferred coder when it is signed in', () => {
    expect(chooseCoder('claude-code', avail('signed-in', 'signed-in'))).toEqual({ coder: 'claude-code', pending: false, blocked: false });
    expect(chooseCoder('codex', avail('signed-in', 'signed-in'))).toEqual({ coder: 'codex', pending: false, blocked: false });
  });

  it('decides on a signed-in preference without waiting for the other read', () => {
    expect(chooseCoder('claude-code', avail('signed-in', 'checking'))).toEqual({ coder: 'claude-code', pending: false, blocked: false });
  });

  it('goes to a signed-in coder when the preferred one is signed out (the reported bug)', () => {
    expect(chooseCoder('claude-code', avail('signed-out', 'signed-in'))).toEqual({ coder: 'codex', pending: false, blocked: false });
    expect(chooseCoder('codex', avail('signed-in', 'signed-out'))).toEqual({ coder: 'claude-code', pending: false, blocked: false });
  });

  it('falls back to the preferred coder, blocked, when none is signed in', () => {
    expect(chooseCoder('codex', avail('signed-out', 'signed-out'))).toEqual({ coder: 'codex', pending: false, blocked: true });
  });

  it('holds the answer while a read that could change it is still out', () => {
    expect(chooseCoder('claude-code', avail('checking', 'signed-in')).pending).toBe(true);
    expect(chooseCoder('claude-code', avail('signed-out', 'checking'))).toEqual({ coder: 'claude-code', pending: true, blocked: false });
    expect(chooseCoder('claude-code', uniformAvailability('checking')).pending).toBe(true);
  });

  it('never reads a failed status as signed out, and never overrides a preference on it', () => {
    // Unknown preference: kept, not blocked — there is no evidence either way.
    expect(chooseCoder('claude-code', avail('unknown', 'signed-in'))).toEqual({ coder: 'claude-code', pending: false, blocked: false });
    expect(chooseCoder('claude-code', uniformAvailability('unknown'))).toEqual({ coder: 'claude-code', pending: false, blocked: false });
    // Signed-out preference, other unknown: not switched to a coder nobody could check.
    expect(chooseCoder('claude-code', avail('signed-out', 'unknown'))).toEqual({ coder: 'claude-code', pending: false, blocked: true });
  });

  it('keeps an explicit pick even when it is signed out — the caller says so', () => {
    expect(chooseCoder('codex', avail('signed-out', 'signed-in'), 'claude-code')).toEqual({ coder: 'claude-code', pending: false, blocked: true });
    expect(chooseCoder('claude-code', avail('signed-in', 'checking'), 'codex')).toEqual({ coder: 'codex', pending: true, blocked: false });
  });
});

describe('signInFromResult', () => {
  it('reads the CLI’s own loggedIn, and a failed read as unknown', () => {
    expect(signInFromResult({ success: true, status: { loggedIn: true } })).toBe('signed-in');
    expect(signInFromResult({ success: true, status: { loggedIn: false } })).toBe('signed-out');
    expect(signInFromResult({ success: false, error: 'Not connected' })).toBe('unknown');
    expect(signInFromResult({ success: false, error: 'HTTP 403' })).toBe('unknown');
    expect(signInFromResult(undefined)).toBe('unknown');
  });
});
