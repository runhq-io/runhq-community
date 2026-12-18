// @vitest-environment jsdom
/**
 * The project-scoped audit cache — the thing that makes it affordable to show a
 * review verdict on EVERY job row rather than only on the open job's header.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PrAudit } from '@runhq/server-protocol';

const githubCall = vi.fn();
vi.mock('./githubApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApi')>()),
  githubCall: (...args: unknown[]) => githubCall(...args),
}));

const { usePrAuditStore } = await import('./prAuditStore');

const audit = (prNumber: number, over: Partial<PrAudit> = {}): PrAudit => ({
  id: `a${prNumber}`, projectId: 'p1', prNumber, status: 'completed', verdict: 'pass',
  summary: 'ok', issues: [], error: null, trigger: 'auto', jobId: null, headRef: null,
  model: null, createdAt: 1, updatedAt: 1, ...over,
} as unknown as PrAudit);

const byPr = (projectId = 'p1') => usePrAuditStore.getState().audits.get(projectId)?.byPr;

type Listener = (e: { audit: PrAudit }) => void;
let listeners: Listener[] = [];
let teardown: (() => void) | null = null;

beforeEach(() => {
  githubCall.mockReset();
  usePrAuditStore.getState().clearAll();
});
afterEach(() => {
  teardown?.();
  teardown = null;
  listeners = [];
  usePrAuditStore.getState().clearAll();
  delete (window as { server?: unknown }).server;
  vi.useRealTimers();
});

function installWs() {
  (window as { server?: unknown }).server = {
    github: {
      onPrAuditUpdated: (cb: Listener) => {
        listeners.push(cb);
        return () => { listeners = listeners.filter((l) => l !== cb); };
      },
    },
  };
  teardown = usePrAuditStore.getState().setupListeners();
}

describe('ensureAudits', () => {
  it('indexes the project list by PR number', async () => {
    githubCall.mockResolvedValue([audit(1), audit(2)]);
    await usePrAuditStore.getState().ensureAudits('p1');
    expect([...byPr()!.keys()]).toEqual([1, 2]);
    expect(githubCall).toHaveBeenCalledWith('GET', '/api/projects/p1/github/audits');
  });

  it('serves a fresh project without a second request, and re-reads on force', async () => {
    githubCall.mockResolvedValue([audit(1)]);
    await usePrAuditStore.getState().ensureAudits('p1');
    await usePrAuditStore.getState().ensureAudits('p1');
    expect(githubCall).toHaveBeenCalledTimes(1);
    await usePrAuditStore.getState().ensureAudits('p1', { force: true });
    expect(githubCall).toHaveBeenCalledTimes(2);
  });

  it('dedupes concurrent callers into one request', async () => {
    let resolve!: (l: PrAudit[]) => void;
    githubCall.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const a = usePrAuditStore.getState().ensureAudits('p1');
    const b = usePrAuditStore.getState().ensureAudits('p1');
    resolve([audit(1)]);
    await Promise.all([a, b]);
    expect(githubCall).toHaveBeenCalledTimes(1);
  });

  it('a failed read keeps what we already hold rather than blanking the list', async () => {
    githubCall.mockResolvedValueOnce([audit(1)]);
    await usePrAuditStore.getState().ensureAudits('p1');
    githubCall.mockRejectedValueOnce(new Error('boom'));
    await usePrAuditStore.getState().ensureAudits('p1', { force: true });
    expect(byPr()!.get(1)).toBeTruthy();
  });

  it('a never-loaded project still settles, so consumers stop waiting forever', async () => {
    githubCall.mockRejectedValue(new Error('no route on this server version'));
    await usePrAuditStore.getState().ensureAudits('p1');
    const entry = usePrAuditStore.getState().audits.get('p1')!;
    expect(entry.fetchedAt).not.toBeNull();
    expect(entry.byPr.size).toBe(0);
    // ...and the next ensure retries at once rather than waiting out the TTL.
    githubCall.mockResolvedValue([audit(3)]);
    await usePrAuditStore.getState().ensureAudits('p1');
    expect(byPr()!.get(3)).toBeTruthy();
  });

  it('drops a result that resolves after the workspace was switched', async () => {
    let resolve!: (l: PrAudit[]) => void;
    githubCall.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const inFlight = usePrAuditStore.getState().ensureAudits('p1');
    usePrAuditStore.getState().clearAll();
    resolve([audit(1)]);
    await inFlight;
    expect(usePrAuditStore.getState().audits.size).toBe(0);
  });
});

describe('the pr-audit:updated push', () => {
  it('lands on a tracked project without a refetch', async () => {
    installWs();
    githubCall.mockResolvedValue([]);
    await usePrAuditStore.getState().ensureAudits('p1');
    listeners.forEach((l) => l({ audit: audit(5, { status: 'running', verdict: null, updatedAt: 4 }) }));
    expect(byPr()!.get(5)!.status).toBe('running');
    expect(githubCall).toHaveBeenCalledTimes(1);
  });

  it('is ignored for a project we do not track', () => {
    installWs();
    listeners.forEach((l) => l({ audit: audit(5, { projectId: 'other' }) }));
    expect(usePrAuditStore.getState().audits.size).toBe(0);
  });

  it('never regresses a PR to an older state, whatever the arrival order', async () => {
    installWs();
    githubCall.mockResolvedValue([]);
    await usePrAuditStore.getState().ensureAudits('p1');
    listeners.forEach((l) => l({ audit: audit(5, { status: 'completed', updatedAt: 9 }) }));
    // A late, out-of-order push describing the earlier 'running' state.
    listeners.forEach((l) => l({ audit: audit(5, { status: 'running', verdict: null, updatedAt: 4 }) }));
    expect(byPr()!.get(5)!.status).toBe('completed');
  });
});

/**
 * `terminalSessionId` is NOT persisted — the server decorates it at read time
 * from an in-memory map, and `attachTerminalSession` re-emits the audit WITHOUT
 * bumping `updatedAt` (PrAuditService: "Nothing is written to the database").
 * So two records at the same `updatedAt` describe the same stored row and can
 * differ only in that decoration — which means `updatedAt` alone cannot order
 * them, and a session-less snapshot must not be allowed to erase a live one.
 */
describe('the watch-in-a-terminal handle', () => {
  const running = (over: Partial<PrAudit> = {}) =>
    audit(9, { status: 'running', verdict: null, summary: null, updatedAt: 5, ...over });

  it('survives a snapshot taken before the terminal attached', async () => {
    installWs();
    // The GET is issued BEFORE the session exists, so its payload carries none.
    let resolve!: (l: PrAudit[]) => void;
    githubCall.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const inFlight = usePrAuditStore.getState().ensureAudits('p1');

    // The engine attaches a terminal and re-emits at the SAME updatedAt.
    listeners.forEach((l) => l({ audit: running({ terminalSessionId: 'sess-1' }) }));
    expect(byPr()!.get(9)!.terminalSessionId).toBe('sess-1');

    // The stale snapshot lands last and must not strip the session — doing so
    // takes the "watch it work" button off the badge until the audit finishes.
    resolve([running()]);
    await inFlight;
    expect(byPr()!.get(9)!.terminalSessionId).toBe('sess-1');
  });

  it('is dropped when the audit genuinely settles', async () => {
    installWs();
    githubCall.mockResolvedValue([running({ terminalSessionId: 'sess-1' })]);
    await usePrAuditStore.getState().ensureAudits('p1');
    // `finish()` nulls the handle AND bumps updatedAt — a strictly newer row,
    // so the preserve rule must not resurrect a dead session id.
    listeners.forEach((l) => l({ audit: audit(9, { status: 'completed', updatedAt: 20, terminalSessionId: null }) }));
    expect(byPr()!.get(9)!.terminalSessionId).toBeNull();
    expect(byPr()!.get(9)!.status).toBe('completed');
  });
});
