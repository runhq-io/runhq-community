import { describe, it, expect, beforeEach } from 'vitest';
import { coderOwningPty, markCoderLaunched, __resetCoderPtyOwnership } from './coderPtyOwnership.js';

beforeEach(() => __resetCoderPtyOwnership());

/**
 * Probing `/proc` alone is FAIL-OPEN. A coder launch is fire-and-forget: the executor writes
 * `codex …` into the PTY and returns, and bash needs a moment to fork. A node running in that
 * gap probes, sees no coder, decides the shell is free, and writes — and its bytes land in the
 * TUI that comes up milliseconds later. Worse, `injectEnv` writes the PATH of a file holding
 * secret VALUES; the shell never sources it, so the file is still there for the coder to read.
 */
describe('coderOwningPty — the launch/fork race', () => {
  const noCoderYet = { isCoderAlive: () => false };

  it('a PTY a coder was just launched into is OWNED, even before its process exists', () => {
    markCoderLaunched('sess-1', 'codex', 1_000);
    expect(coderOwningPty({ ...noCoderYet, now: () => 1_050 }, 'sess-1', false)).not.toBeNull();
  });

  it('the process tree takes over as soon as it can see the coder', () => {
    markCoderLaunched('sess-1', 'codex', 1_000);
    const alive = { isCoderAlive: (_id: string, k: string) => k === 'claude', now: () => 1_500 };
    expect(coderOwningPty(alive, 'sess-1', false)).toBe('claude');
  });

  it('reports the coder we actually launched during the boot window', () => {
    // The window used to answer a hardcoded 'codex'. A caller that names the coder in a
    // message to the model would have named the wrong one.
    markCoderLaunched('sess-1', 'claude', 1_000);
    expect(coderOwningPty({ isCoderAlive: () => false, now: () => 1_050 }, 'sess-1', false)).toBe('claude');
  });

  it('a /proc read failure does not fail OPEN inside the boot window', () => {
    // isCoderAlive returns false on any /proc error — indistinguishable from "no coder".
    markCoderLaunched('sess-1', 'codex', 1_000);
    expect(coderOwningPty({ isCoderAlive: () => false, now: () => 2_000 }, 'sess-1', false)).not.toBeNull();
  });

  it('releases the PTY when the grace expires and no coder ever appeared', () => {
    // A launch that produced nothing (typo'd command, missing binary) must not wedge the
    // terminal forever.
    markCoderLaunched('sess-1', 'codex', 1_000);
    expect(coderOwningPty({ ...noCoderYet, now: () => 1_000 + 60_000 }, 'sess-1', false)).toBeNull();
  });

  it('a PTY nobody launched a coder into is free', () => {
    expect(coderOwningPty({ ...noCoderYet, now: () => 1_000 }, 'sess-1', false)).toBeNull();
  });

  it('a freshly-created PTY is free, and forgets any record from a reused id', () => {
    markCoderLaunched('sess-1', 'codex', 1_000);
    expect(coderOwningPty({ ...noCoderYet, now: () => 1_050 }, 'sess-1', true)).toBeNull();
    // ...and the stale record is gone, so it stays free.
    expect(coderOwningPty({ ...noCoderYet, now: () => 1_060 }, 'sess-1', false)).toBeNull();
  });
});

import { __coderPtyOwnershipSize } from './coderPtyOwnership.js';

describe('the launch record map stays bounded', () => {
  it('sweeps entries older than the boot window on each new launch', () => {
    // Many coders launched over time, their terminals never written to again. Without the
    // sweep the map would grow one entry per launch, forever, on a long-lived server.
    for (let i = 0; i < 100; i++) {
      markCoderLaunched(`sess-${i}`, 'codex', i);   // one every "1ms", all long-since expired
    }
    // A launch now, far past the grace window for all the above.
    markCoderLaunched('sess-fresh', 'codex', 1_000_000);
    // Only the fresh one survives — the 100 stale entries were reaped.
    expect(__coderPtyOwnershipSize()).toBe(1);
  });

  it('keeps entries still inside the window', () => {
    markCoderLaunched('sess-a', 'codex', 1_000);
    markCoderLaunched('sess-b', 'codex', 1_100);   // 100ms later, both within 20s
    expect(__coderPtyOwnershipSize()).toBe(2);
  });
});
