import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import { TurnTraceStore, TRACE_RETENTION_MS } from './TurnTraceStore.js';

function makeStore(now?: () => Date) {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE assistant_turns (
      turn_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE assistant_turn_events (
      turn_id TEXT NOT NULL, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (turn_id, seq));
  `);
  return { store: new TurnTraceStore(drizzle(sqlite, { schema }), now), sqlite };
}

describe('TurnTraceStore', () => {
  it('numbers a turn\'s events from 1, per turn, and lists them back in order with the turn\'s room and agent', () => {
    const { store } = makeStore();
    expect(store.append('t1', 'room1', 'ag1', { type: 'assistant', message: { content: [] } })).toBe(1);
    expect(store.append('t1', 'room1', 'ag1', { type: 'user' })).toBe(2);
    expect(store.append('t2', 'room2', 'ag2', { type: 'assistant' })).toBe(1);
    expect(store.append('t1', 'room1', 'ag1', { type: 'result', subtype: 'success' })).toBe(3);

    expect(store.list('t1')).toEqual({
      turnId: 't1',
      channelId: 'room1',
      agentId: 'ag1',
      events: [{ type: 'assistant', message: { content: [] } }, { type: 'user' }, { type: 'result', subtype: 'success' }],
    });
    expect(store.list('t2')).toMatchObject({ channelId: 'room2', agentId: 'ag2', events: [{ type: 'assistant' }] });
  });

  it('returns null for a turn that left no trace', () => {
    const { store } = makeStore();
    expect(store.list('nope')).toBeNull();
  });

  it('the turn row is written once, with the first event, and the first event\'s attribution wins', () => {
    const { store, sqlite } = makeStore();
    store.append('t1', 'room1', 'ag1', { type: 'a' });
    store.append('t1', 'roomX', 'agX', { type: 'b' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM assistant_turns').get()).toEqual({ n: 1 });
    expect(store.list('t1')).toMatchObject({ channelId: 'room1', agentId: 'ag1' });
  });

  it('orders by seq, not by time or insertion', () => {
    const { store, sqlite } = makeStore();
    store.append('t1', 'room1', 'ag1', { type: 'first' });
    store.append('t1', 'room1', 'ag1', { type: 'second' });
    // A burst shares a millisecond; a reader must not depend on created_at.
    sqlite.prepare('UPDATE assistant_turn_events SET created_at = 0').run();
    expect(store.list('t1')!.events.map((e) => e.type)).toEqual(['first', 'second']);
  });

  it('skips an event row that will not parse rather than losing the trace', () => {
    const { store, sqlite } = makeStore();
    store.append('t1', 'room1', 'ag1', { type: 'ok' });
    sqlite.prepare("INSERT INTO assistant_turn_events (turn_id, channel_id, seq, event, created_at) VALUES ('t1', 'room1', 2, '{not json', 0)").run();
    store.append('t1', 'room1', 'ag1', { type: 'after' });
    expect(store.list('t1')!.events.map((e) => e.type)).toEqual(['ok', 'after']);
  });

  it('prunes whole turns older than the window — on the turn\'s start, never an event\'s', () => {
    let clock = new Date('2026-09-01T00:00:00Z').getTime();
    const { store, sqlite } = makeStore(() => new Date(clock));
    store.append('old', 'room1', 'ag1', { type: 'a' });
    clock += TRACE_RETENTION_MS - 1000; // the old turn's last event lands just inside the window
    store.append('old', 'room1', 'ag1', { type: 'b' });
    store.append('fresh', 'room1', 'ag1', { type: 'a' });
    clock += 2000; // now the old turn STARTED more than the window ago

    expect(store.pruneOlderThan(TRACE_RETENTION_MS)).toBe(1);

    expect(store.list('old')).toBeNull();
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM assistant_turn_events WHERE turn_id = 'old'").get()).toEqual({ n: 0 });
    expect(store.list('fresh')).toMatchObject({ events: [{ type: 'a' }] });
    expect(store.pruneOlderThan(TRACE_RETENTION_MS)).toBe(0);
  });

  it('prunes more turns than one statement can bind', () => {
    let clock = 0;
    const { store } = makeStore(() => new Date(clock));
    for (let i = 0; i < 1203; i++) store.append(`t${i}`, 'room1', 'ag1', { type: 'a' });
    clock = 10_000;
    expect(store.pruneOlderThan(5_000)).toBe(1203);
    expect(store.list('t0')).toBeNull();
    expect(store.list('t1202')).toBeNull();
  });
});
