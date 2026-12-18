import { describe, it, expect } from 'vitest';
import { ChannelStartTracker } from './ChannelStartTracker.js';

describe('ChannelStartTracker', () => {
  it('generates a stable bootId per instance', () => {
    const t = new ChannelStartTracker();
    const first = t.bootId;
    const second = t.bootId;
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('different instances have different bootIds', () => {
    expect(new ChannelStartTracker().bootId).not.toBe(new ChannelStartTracker().bootId);
  });

  it('wasStarted is false by default for any (channel, command)', () => {
    const t = new ChannelStartTracker();
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(false);
  });

  it('markStarted makes wasStarted true for that (channel, command) only', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(true);
    expect(t.wasStarted('ch_a', 'cmd2')).toBe(false);
    expect(t.wasStarted('ch_b', 'cmd1')).toBe(false);
  });

  it('multiple commands per channel track independently', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    t.markStarted('ch_a', 'cmd2');
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(true);
    expect(t.wasStarted('ch_a', 'cmd2')).toBe(true);
  });

  it('markStarted is idempotent', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    t.markStarted('ch_a', 'cmd1');
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(true);
  });

  it('reset() clears all channels and commands', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    t.markStarted('ch_b', 'cmd2');
    t.reset();
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(false);
    expect(t.wasStarted('ch_b', 'cmd2')).toBe(false);
  });

  it('reset(channelId) clears only that channel', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    t.markStarted('ch_b', 'cmd2');
    t.reset('ch_a');
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(false);
    expect(t.wasStarted('ch_b', 'cmd2')).toBe(true);
  });

  it('reset(channelId, commandId) clears just that entry', () => {
    const t = new ChannelStartTracker();
    t.markStarted('ch_a', 'cmd1');
    t.markStarted('ch_a', 'cmd2');
    t.reset('ch_a', 'cmd1');
    expect(t.wasStarted('ch_a', 'cmd1')).toBe(false);
    expect(t.wasStarted('ch_a', 'cmd2')).toBe(true);
  });
});
