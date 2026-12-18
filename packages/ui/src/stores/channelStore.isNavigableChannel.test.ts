/**
 * Unit tests for isNavigableChannel — the single source of truth for "is this
 * channel a navigable sidebar entry, or agent/internal/session machinery?".
 *
 * Regression context: the mobile sidebar rendered the raw channel list and so
 * flooded with repeated agent rows (e.g. "clawd-coder" ×N), per-job workflow
 * channels (wf-job_*), and per-agent editor threads (__editor:*). The web
 * sidebar filters all of these; this predicate unifies that filtering.
 */
import { describe, it, expect } from 'vitest';
import { isNavigableChannel } from './channelStore';

const ch = (over: Partial<Parameters<typeof isNavigableChannel>[0]>) => ({
  id: 'c',
  type: 'chat',
  enabledFeatures: ['chat'],
  ...over,
});

describe('isNavigableChannel', () => {
  it('keeps real channels (chat / todo / files / browser)', () => {
    expect(isNavigableChannel(ch({ type: 'chat', enabledFeatures: ['chat'] }))).toBe(true);
    expect(isNavigableChannel(ch({ type: 'todo', enabledFeatures: ['chat'] }))).toBe(true);
    expect(isNavigableChannel(ch({ type: 'files', enabledFeatures: [] }))).toBe(true);
    expect(isNavigableChannel(ch({ type: 'browser', enabledFeatures: [] }))).toBe(true);
  });

  it('excludes agent channels (feature "agent") — agents live in the Dashboard', () => {
    expect(isNavigableChannel(ch({ type: 'chat', enabledFeatures: ['agent'] }))).toBe(false);
    expect(isNavigableChannel(ch({ type: 'chat', enabledFeatures: ['chat', 'agent'] }))).toBe(false);
  });

  it('excludes internal machinery (workflow + agent-edit editor threads)', () => {
    expect(isNavigableChannel(ch({ type: 'workflow', enabledFeatures: [] }))).toBe(false);
    expect(isNavigableChannel(ch({ type: 'agent-edit', enabledFeatures: ['chat'] }))).toBe(false);
  });

  it('excludes the chat thread backing a job session', () => {
    const sessions = new Set(['sess1']);
    expect(isNavigableChannel(ch({ id: 'sess1', type: 'chat' }), sessions)).toBe(false);
    // A non-session chat channel is unaffected by the session set.
    expect(isNavigableChannel(ch({ id: 'other', type: 'chat' }), sessions)).toBe(true);
    // Without a session set, nothing is treated as session-backing.
    expect(isNavigableChannel(ch({ id: 'sess1', type: 'chat' }))).toBe(true);
  });

  it('tolerates missing enabledFeatures', () => {
    expect(isNavigableChannel({ id: 'c', type: 'chat' })).toBe(true);
    expect(isNavigableChannel({ id: 'c', type: 'chat', enabledFeatures: null })).toBe(true);
  });
});
