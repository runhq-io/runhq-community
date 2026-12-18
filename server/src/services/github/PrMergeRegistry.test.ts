import { describe, it, expect } from 'vitest';
import { PrMergeRegistry, type InFlightMerge } from './PrMergeRegistry.js';
import type { PrMergeChangePayload } from '@runhq/server-protocol';

const entry = (over: Partial<InFlightMerge> = {}): InFlightMerge => ({
  projectId: 'p1', prNumber: 7, method: 'merge', headRef: 'ticket-7',
  startedAt: 1000, userId: 'u1', userName: 'Sam', ...over,
});

function make() {
  const emitted: PrMergeChangePayload[] = [];
  const registry = new PrMergeRegistry({ emit: (p) => emitted.push(p) });
  return { registry, emitted };
}

describe('PrMergeRegistry', () => {
  it('admits the first claim and refuses a second for the same PR', () => {
    const { registry } = make();
    expect(registry.claim(entry())).toBe(true);
    expect(registry.claim(entry({ userId: 'u2', userName: 'Alex' }))).toBe(false);
    // The original holder is untouched — the loser must not overwrite attribution.
    expect(registry.get('p1', 7)?.userName).toBe('Sam');
  });

  it('keeps different PRs and different projects independent', () => {
    const { registry } = make();
    expect(registry.claim(entry())).toBe(true);
    expect(registry.claim(entry({ prNumber: 8 }))).toBe(true);
    expect(registry.claim(entry({ projectId: 'p2' }))).toBe(true);
  });

  it('allows a fresh claim after release', () => {
    const { registry } = make();
    registry.claim(entry());
    registry.release('p1', 7);
    expect(registry.get('p1', 7)).toBeNull();
    expect(registry.claim(entry())).toBe(true);
  });

  it('broadcasts the claim and the release, and nothing on a redundant release', () => {
    const { registry, emitted } = make();
    registry.claim(entry());
    registry.release('p1', 7);
    registry.release('p1', 7); // never claimed / already released
    expect(emitted).toEqual([
      { projectId: 'p1', prNumber: 7, inFlight: { userId: 'u1', userName: 'Sam', startedAt: 1000 } },
      { projectId: 'p1', prNumber: 7, inFlight: null },
    ]);
  });

  it('does not broadcast for the refused claim', () => {
    const { registry, emitted } = make();
    registry.claim(entry());
    registry.claim(entry());
    expect(emitted).toHaveLength(1);
  });

  it('carries a null actor rather than coercing it', () => {
    // authMode 'none' — an authorized request with no user.
    const { registry, emitted } = make();
    registry.claim(entry({ userId: null, userName: null }));
    expect(registry.get('p1', 7)?.userName).toBeNull();
    expect(emitted[0].inFlight).toEqual({ userId: null, userName: null, startedAt: 1000 });
  });

  it('lists only the requested project', () => {
    const { registry } = make();
    registry.claim(entry());
    registry.claim(entry({ prNumber: 8 }));
    registry.claim(entry({ projectId: 'p2', prNumber: 9 }));
    expect(registry.listForProject('p1').map((e) => e.prNumber).sort()).toEqual([7, 8]);
  });

  it('maps an entry to the wire shape, and null to null', () => {
    expect(PrMergeRegistry.toInFlight(entry())).toEqual({ userId: 'u1', userName: 'Sam', startedAt: 1000 });
    expect(PrMergeRegistry.toInFlight(null)).toBeNull();
  });
});
