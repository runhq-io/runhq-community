/**
 * What each chat turn did — the trace events per `turnId`, shared by the
 * live pending block and the persisted reply.
 *
 * One cache, two feeds. While a turn runs, the room's `assistant:trace`
 * broadcast appends events here (deduped by `seq`: a reconnect replays, a
 * socket can deliver twice). When the reply arrives, the same entry renders
 * under the message — nothing is fetched for a turn the viewer watched.
 * A turn the viewer did NOT watch (they opened the room later, or joined
 * mid-turn) is filled from `GET /assistant/turns/:turnId/trace`, once per
 * session: a turn that left no trace (every reply from before traces
 * existed) is remembered as empty rather than re-asked on every scroll.
 *
 * `seq` is the server's — 1-based and dense per turn (TurnTraceStore) — so
 * a fetched list's position IS its seq, and a fetched prefix merges with
 * live events by the same key.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { AssistantTraceEvent } from '@runhq/server-protocol';

interface TurnEntry {
  bySeq: Map<number, AssistantTraceEvent>;
  /** The events in seq order; rebuilt on change and reused between them — `useSyncExternalStore` compares by identity. */
  snapshot: AssistantTraceEvent[] | null;
  /** The persisted trace: not asked for, in flight, or answered (with events or with none). */
  fetch: 'idle' | 'loading' | 'settled';
}

const EMPTY: AssistantTraceEvent[] = [];
const turns = new Map<string, TurnEntry>();
const listeners = new Map<string, Set<() => void>>();

function entryFor(turnId: string): TurnEntry {
  let entry = turns.get(turnId);
  if (!entry) {
    entry = { bySeq: new Map(), snapshot: null, fetch: 'idle' };
    turns.set(turnId, entry);
  }
  return entry;
}

function notify(turnId: string): void {
  const entry = turns.get(turnId);
  if (entry) entry.snapshot = null;
  listeners.get(turnId)?.forEach((fn) => fn());
}

function snapshotOf(turnId: string): AssistantTraceEvent[] | undefined {
  const entry = turns.get(turnId);
  if (!entry) return undefined;
  if (entry.bySeq.size === 0) return entry.fetch === 'settled' ? EMPTY : undefined;
  if (!entry.snapshot) {
    entry.snapshot = [...entry.bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, event]) => event);
  }
  return entry.snapshot;
}

/**
 * One live event of a turn. Returns whether it was new. The first event
 * seen of a turn that is already under way (`seq` past 1 — the viewer
 * joined mid-turn) also asks the server for what came before it.
 */
export function appendTraceEvent(turnId: string, seq: number, event: AssistantTraceEvent): boolean {
  if (!Number.isFinite(seq)) return false;
  const known = turns.has(turnId);
  const entry = entryFor(turnId);
  if (entry.bySeq.has(seq)) return false;
  entry.bySeq.set(seq, event);
  notify(turnId);
  if (!known && seq > 1) loadTrace(turnId);
  return true;
}

/** The trace as known now: `undefined` when nothing is known yet, `[]` when the turn left none. */
export function traceEventsFor(turnId: string): AssistantTraceEvent[] | undefined {
  return snapshotOf(turnId);
}

/**
 * Fill a turn's trace from the server, once. A failure — a 404 for a turn
 * from before traces existed, a network error — settles the entry as empty:
 * the reply renders without its work, and the room never shows an error
 * for a note that was never part of the record.
 */
export function loadTrace(turnId: string): void {
  const entry = entryFor(turnId);
  if (entry.fetch !== 'idle') return;
  const getTrace = window.server?.assistant?.getTrace;
  if (!getTrace) {
    entry.fetch = 'settled';
    notify(turnId);
    return;
  }
  entry.fetch = 'loading';
  Promise.resolve()
    .then(() => getTrace(turnId))
    .then((data) => {
      const events: AssistantTraceEvent[] = Array.isArray(data?.events) ? data.events : [];
      // Position is seq: the store hands them back in seq order, 1-based and dense.
      events.forEach((event, i) => {
        if (!entry.bySeq.has(i + 1)) entry.bySeq.set(i + 1, event);
      });
    })
    .catch(() => undefined)
    .then(() => {
      entry.fetch = 'settled';
      notify(turnId);
    });
}

/**
 * A turn's events, live. Subscribes to the turn and — for a turn nothing is
 * known about — asks the server for its persisted trace.
 */
export function useTurnTrace(turnId: string | null): AssistantTraceEvent[] | undefined {
  const subscribe = useCallback((fn: () => void) => {
    if (!turnId) return () => {};
    let set = listeners.get(turnId);
    if (!set) {
      set = new Set();
      listeners.set(turnId, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) listeners.delete(turnId);
    };
  }, [turnId]);
  const getSnapshot = useCallback(() => (turnId ? snapshotOf(turnId) : undefined), [turnId]);
  const events = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (turnId && !turns.has(turnId)) loadTrace(turnId);
  }, [turnId]);
  return events;
}

export function __resetTurnTracesForTest(): void {
  turns.clear();
  listeners.clear();
}
