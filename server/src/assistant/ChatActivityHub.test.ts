/**
 * The count behind the Agent Chat button: which chats are working or armed,
 * and the `chat:activity` news that keeps a client's copy of it true.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatActivity } from '@runhq/server-protocol';
import { ChatActivityHub } from './ChatActivityHub.js';

describe('ChatActivityHub', () => {
  let armed: Map<string, number>;
  let published: Array<[string, ChatActivity]>;
  let hub: ChatActivityHub;

  beforeEach(() => {
    armed = new Map();
    published = [];
    hub = new ChatActivityHub({
      armedCount: (id) => armed.get(id) ?? 0,
      armedCounts: () => armed,
      publish: (id, activity) => published.push([id, activity]),
    });
  });

  it('snapshots every active chat — working, armed, or both — and leaves idle ones out', () => {
    armed.set('armed-only', 2);
    armed.set('both', 1);
    armed.set('disarmed', 0);
    hub.setWorking('working-only', true);
    hub.setWorking('both', true);

    expect(Object.fromEntries(hub.snapshot())).toEqual({
      'armed-only': { working: false, armed: 2 },
      both: { working: true, armed: 1 },
      'working-only': { working: true, armed: 0 },
    });
  });

  it('publishes a turn taking and releasing the room', () => {
    hub.setWorking('c1', true);
    hub.setWorking('c1', false);
    expect(published).toEqual([
      ['c1', { working: true, armed: 0 }],
      ['c1', { working: false, armed: 0 }],
    ]);
    expect(hub.snapshot().size).toBe(0);
  });

  it('reads the armed count from its owner when told it changed, and publishes only a real change', () => {
    armed.set('c1', 1);
    hub.armedChanged('c1');
    // A repeating schedule fired: told, but nothing moved.
    hub.armedChanged('c1');
    armed.set('c1', 0);
    hub.armedChanged('c1');
    expect(published).toEqual([
      ['c1', { working: false, armed: 1 }],
      ['c1', { working: false, armed: 0 }],
    ]);
  });

  it('announces a chat it has not published since boot even when it now reads idle', () => {
    // Armed before boot, its last automation spent now: viewers saw it active.
    hub.armedChanged('c1');
    expect(published).toEqual([['c1', { working: false, armed: 0 }]]);
  });

  it('never throws into the turn or the write that told it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exploding = new ChatActivityHub({
      armedCount: () => { throw new Error('db gone'); },
      armedCounts: () => new Map(),
      publish: () => { throw new Error('socket gone'); },
    });
    expect(() => exploding.setWorking('c1', true)).not.toThrow();
    expect(() => exploding.armedChanged('c1')).not.toThrow();
  });
});
