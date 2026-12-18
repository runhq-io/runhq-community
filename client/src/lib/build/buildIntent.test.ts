import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  stashBuildDraft,
  readBuildDraft,
  clearBuildDraft,
  stashPendingBuild,
  readPendingBuild,
  clearPendingBuild,
  promoteDraftToPendingBuild,
  PENDING_BUILD_TTL_MS,
  type BuildIntent,
} from './buildIntent';

// jsdom isn't configured for this project's client tests (environment: 'node'),
// so the two Storage surfaces are provided here. Keeping them separate is the
// point of the test: a draft must NOT be readable as a pending build.
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  } as Storage;
}

const INTENT: BuildIntent = {
  prompt: 'a habit tracker with streaks',
  projectName: 'Habit Tracker',
  coder: 'claude-code',
};

const ME = 'user_a';
const SOMEONE_ELSE = 'user_b';

beforeEach(() => {
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('build draft', () => {
  it('round-trips what the user typed', () => {
    stashBuildDraft(INTENT, ME);
    expect(readBuildDraft(ME)).toEqual(INTENT);
  });

  it('is empty before anything is stashed, and after it is cleared', () => {
    expect(readBuildDraft(ME)).toBeNull();
    stashBuildDraft(INTENT, ME);
    clearBuildDraft();
    expect(readBuildDraft(ME)).toBeNull();
  });

  it('does not expire — the tab is its scope', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    stashBuildDraft(INTENT, ME);
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    expect(readBuildDraft(ME)).toEqual(INTENT);
  });

  it('survives storage being unavailable without throwing', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
      removeItem: () => { throw new Error('denied'); },
    } as unknown as Storage);
    expect(() => stashBuildDraft(INTENT)).not.toThrow();
    expect(readBuildDraft(ME)).toBeNull();
    expect(() => clearBuildDraft()).not.toThrow();
  });
});

describe('pending build', () => {
  it('is scoped to one workspace', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    expect(readPendingBuild('ws_a', ME)).toEqual(INTENT);
    expect(readPendingBuild('ws_b', ME)).toBeNull();
  });

  it('clears', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    clearPendingBuild('ws_a');
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('expires so a forgotten idea never starts an agent later', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    stashPendingBuild('ws_a', INTENT, ME);

    vi.setSystemTime(Date.now() + PENDING_BUILD_TTL_MS - 1000);
    expect(readPendingBuild('ws_a', ME)).toEqual(INTENT);

    vi.setSystemTime(Date.now() + 2000);
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('drops an expired entry on read rather than re-reading it forever', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    stashPendingBuild('ws_a', INTENT, ME);
    vi.setSystemTime(Date.now() + PENDING_BUILD_TTL_MS + 1000);
    readPendingBuild('ws_a', ME);
    expect(localStorage.getItem('runhq:pendingBuild:ws_a')).toBeNull();
  });

  it('rejects a record with an unknown version', () => {
    localStorage.setItem(
      'runhq:pendingBuild:ws_a',
      JSON.stringify({ ...INTENT, v: 99, createdAt: Date.now(), userId: ME }),
    );
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('rejects a record naming a coder that no longer exists', () => {
    localStorage.setItem(
      'runhq:pendingBuild:ws_a',
      JSON.stringify({ ...INTENT, coder: 'cursor', v: 1, createdAt: Date.now(), userId: ME }),
    );
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('rejects a record with an empty prompt', () => {
    localStorage.setItem(
      'runhq:pendingBuild:ws_a',
      JSON.stringify({ ...INTENT, prompt: '   ', v: 1, createdAt: Date.now(), userId: ME }),
    );
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('rejects unparseable JSON', () => {
    localStorage.setItem('runhq:pendingBuild:ws_a', '{not json');
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });
});

describe('ownership', () => {
  it('does not hand one account the idea another account typed', () => {
    // Neither store is cleared by logout, so without the owner stamp an idea
    // abandoned at checkout by A would be promoted into the next workspace
    // created in this browser — including B's, after B signs in.
    stashBuildDraft(INTENT, ME);
    expect(readBuildDraft(SOMEONE_ELSE)).toBeNull();
    expect(promoteDraftToPendingBuild('ws_a', SOMEONE_ELSE)).toBeNull();
    // …and A's draft is still intact for A.
    expect(readBuildDraft(ME)).toEqual(INTENT);
  });

  it('does not redeem another account\'s pending build', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    expect(readPendingBuild('ws_a', SOMEONE_ELSE)).toBeNull();
    // Reading as the wrong user must not DESTROY the record either.
    expect(readPendingBuild('ws_a', ME)).toEqual(INTENT);
  });

  it('rejects a record with no owner at all', () => {
    localStorage.setItem(
      'runhq:pendingBuild:ws_a',
      JSON.stringify({ ...INTENT, v: 1, createdAt: Date.now() }),
    );
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('rejects a hand-edited over-long project name', () => {
    // An over-long name would be truncated by the folder slugifier back onto
    // an existing project's directory.
    localStorage.setItem(
      'runhq:pendingBuild:ws_a',
      JSON.stringify({ ...INTENT, projectName: 'x'.repeat(500), v: 1, createdAt: Date.now(), userId: ME }),
    );
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });
});

describe('promoteDraftToPendingBuild', () => {
  it('moves the draft onto the workspace, single-shot', () => {
    stashBuildDraft(INTENT, ME);
    expect(promoteDraftToPendingBuild('ws_a', ME)).toEqual(INTENT);
    expect(readPendingBuild('ws_a', ME)).toEqual(INTENT);
    // Moved, not copied: a second workspace can't inherit the same idea.
    expect(readBuildDraft(ME)).toBeNull();
    expect(promoteDraftToPendingBuild('ws_b', ME)).toBeNull();
    expect(readPendingBuild('ws_b', ME)).toBeNull();
  });

  it('keeps the draft when the durable write cannot be confirmed', () => {
    stashBuildDraft(INTENT, ME);
    // A full or disabled localStorage: setItem throws, so there is no durable
    // copy — clearing the draft anyway would destroy the prompt outright at the
    // moment the workspace it belongs to came into existence.
    const real = localStorage;
    vi.stubGlobal('localStorage', {
      ...real,
      setItem: () => { throw new Error('QuotaExceededError'); },
      getItem: () => null,
      removeItem: () => {},
    } as unknown as Storage);

    expect(promoteDraftToPendingBuild('ws_a', ME)).toBeNull();
    vi.stubGlobal('localStorage', real);
    expect(readBuildDraft(ME)).toEqual(INTENT);
  });

  it('is a no-op when nothing was typed', () => {
    expect(promoteDraftToPendingBuild('ws_a', ME)).toBeNull();
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });
});
