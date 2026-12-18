/**
 * Tests for the preview-page occupancy surface: the injected script (badge +
 * popup) is built from git branch names, ticket titles, and display names —
 * attacker-adjacent input as far as HTML injection goes — and the same-origin
 * API it talks to gates people-and-ticket data behind workspace membership.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  buildPreviewOccupancyScript,
  buildPreviewGonePage,
  createPreviewOccupancyApi,
  jsStringLiteral,
  type PreviewOccupancyApiDeps,
} from './previewOccupancy.js';

const script = (branch: string, by: string | null = null, title: string | null = null): string =>
  buildPreviewOccupancyScript({ kind: 'worktree', jobId: 'job_1', branch, ticketTitle: title, startedByName: by, apiBase: '' });

describe('buildPreviewOccupancyScript — injection safety', () => {
  it('returns a single <script> element no baked value can close', () => {
    const s = script('evil</script><script>alert(1)</script>', 'x</script>y');
    expect(s.startsWith('<script>')).toBe(true);
    expect(s.endsWith('</script>')).toBe(true);
    expect(s.split('</script>').length - 1).toBe(1);
    expect(s).not.toContain('<script>alert(1)');
  });

  it('survives the parser-legal end-tag variants of </script>', () => {
    const END_TAG = /<\/script[\s/>]/gi;
    for (const hostile of ['a</ScRiPt >b', 'a</script\t>b', 'a</script/>b', 'a</SCRIPT>b']) {
      const s = script(hostile);
      expect(s.match(END_TAG)?.length ?? 0).toBe(1);
    }
  });

  it('bakes a context that round-trips byte-exact through the escaping', () => {
    const branch = 'a"b\'c\\d`e f';
    const s = script(branch, 'Ada "the" 🔧');
    const body = s.slice('<script>'.length, -'</script>'.length);
    expect(() => new Function(body)).not.toThrow();
    const literal = body.match(/var CTX = JSON\.parse\((.*)\);/)![1];
    const ctx = JSON.parse(JSON.parse(literal.replace(/\\u003c/g, '<')));
    expect(ctx.branch).toBe(branch);
    expect(ctx.by).toBe('Ada "the" 🔧');
  });

  it('escapes U+2028/U+2029 (JS line terminators legal in JSON)', () => {
    const s = script('a b c');
    expect(s).not.toContain(' ');
    expect(s).not.toContain(' ');
  });

  it('keeps the closed-shadow-root badge, its dismissal, and the mount guard', () => {
    const s = script('feature-x');
    expect(s).toContain('attachShadow');
    expect(s).toContain("mode:'closed'");
    expect(s).toContain('sessionStorage');
    expect(s).toContain('__RUNHQ_PREVIEW_OCCUPANCY__');
  });

  it('the badge prefers the ticket TITLE over the branch id', () => {
    const s = script('ticket-e0000041', 'p2', 'Add nightly export');
    // Baked context carries the title; the label composes title-first with
    // the branch as fallback, keeping the branch on hover.
    expect(s).toContain('CTX.title || CTX.branch');
    expect(s).toContain('Add nightly export');
  });

  it('persists the intent marker per-tab so SPA URL rewrites cannot lose it', () => {
    // Apps redirect (e.g. to /login) and strip unknown query params. Without
    // per-tab persistence, a refresh after such a rewrite had no intent and
    // the mismatch popup could never fire — the reported bug.
    const s = script('feature-x');
    expect(s).toContain('sessionStorage.setItem(FOR_PARAM, expect)');
    expect(s).toContain('sessionStorage.getItem(FOR_PARAM)');
  });

  it('dismissal is scoped per OCCUPANCY, and a live occupancy change re-notifies', () => {
    const s = script('feature-x');
    // key carries the occupancy identity, not just the expected ticket
    expect(s).toContain("occId(state)");
    expect(s).toContain('startOccupancyWatch');
    expect(s).toContain('Reload this page');
    // titles are chips, never quote-wrapped text
    expect(s).toContain('function chip(');
    expect(s).not.toContain('\u201c');
  });

  it('reads the visitor-intent param and talks to the same-origin API', () => {
    const s = buildPreviewOccupancyScript({
      kind: 'main', jobId: null, branch: null, ticketTitle: null, startedByName: null, apiBase: '/preview-proxy/3100',
    });
    expect(s).toContain('__runhq_for');
    expect(s).toContain('/__runhq-preview/state');
    // No mutation on the preview origin — take-over is a deep link, and the
    // script must not carry any takeover endpoint to call.
    expect(s).not.toContain('/__runhq-preview/takeover');
    expect(s).toContain('/preview-proxy/3100');
  });
});

describe('jsStringLiteral', () => {
  it('escapes <, U+2028, U+2029 while staying valid JSON after un-escaping <', () => {
    const out = jsStringLiteral('</script>  ');
    expect(out).not.toContain('<');
    expect(out).not.toContain(' ');
    expect(JSON.parse(out.replace(/\\u003c/g, '<'))).toBe('</script>  ');
  });
});

// ── API handler ──────────────────────────────────────────────────────────────

const OCCUPANT = {
  kind: 'worktree' as const, projectId: 'proj_1', jobId: 'job_cur', branch: 'ticket-cur',
  status: 'ready' as const, startedByUserId: 'user_occ', startedByName: 'Ada', startedAt: 1000,
};
const ENDED = {
  projectId: 'proj_1', port: 3100, jobId: 'job_old', branch: 'ticket-old',
  reason: 'manual' as const, endedAt: 2000, startedByUserId: 'user_old', startedByName: 'Alice',
};

function makeDeps(overrides: Partial<PreviewOccupancyApiDeps> = {}): PreviewOccupancyApiDeps {
  return {
    slotService: {
      occupantForPort: vi.fn(() => OCCUPANT),
      lastEndedForPort: vi.fn(() => ENDED),
    },
    jobService: { get: vi.fn((id: string) => ({ id, projectId: 'proj_1', gitBranch: `branch-${id}` })) },
    ticketForJob: vi.fn(async (id: string) => ({ title: `Ticket ${id}`, description: 'desc' })),
    watchCount: vi.fn(() => 2),
    jobPageUrl: vi.fn((jobId: string, projectId: string) => `https://app/server/srv/project/${projectId}/jobs/${jobId}`),
    ...overrides,
  };
}

function makeRes(): { res: import('node:http').ServerResponse; out: () => { status: number; body: unknown } } {
  let status = 0;
  let body = '';
  const res = {
    writeHead: (s: number) => { status = s; },
    end: (b?: string) => { body = b ?? ''; },
  } as unknown as import('node:http').ServerResponse;
  return { res, out: () => ({ status, body: body ? JSON.parse(body) : null }) };
}

function makeReq(url: string, method = 'GET', jsonBody?: unknown): import('node:http').IncomingMessage {
  const req = new EventEmitter() as unknown as import('node:http').IncomingMessage & {
    url: string; method: string;
    [Symbol.asyncIterator](): AsyncIterator<Buffer>;
  };
  req.url = url;
  req.method = method;
  const chunks = jsonBody === undefined ? [] : [Buffer.from(JSON.stringify(jsonBody))];
  req[Symbol.asyncIterator] = async function* () { yield* chunks; };
  return req;
}

const MEMBER = { sessionAuthenticated: true, user: { userId: 'user_me', userName: 'Me', isOwner: false } };

describe('createPreviewOccupancyApi', () => {
  it('ignores non-occupancy paths (falls through to the app)', async () => {
    const handle = createPreviewOccupancyApi(makeDeps());
    const { res } = makeRes();
    expect(await handle(makeReq('/anything'), res, 3100, MEMBER)).toBe(false);
    expect(await handle(makeReq('/__runhq-preview/other'), res, 3100, MEMBER)).toBe(false);
  });

  it('refuses non-members with a bare 401 — no people or ticket data leaks', async () => {
    const deps = makeDeps();
    const handle = createPreviewOccupancyApi(deps);
    const { res, out } = makeRes();
    expect(await handle(makeReq('/__runhq-preview/state'), res, 3100, { sessionAuthenticated: false, user: null })).toBe(true);
    expect(out().status).toBe(401);
    expect(JSON.stringify(out().body)).not.toContain('Ada');
    expect(deps.slotService.occupantForPort).not.toHaveBeenCalled();
  });

  it('GET state: occupant + ticket + watchers + lastEnded + visitor intent', async () => {
    const handle = createPreviewOccupancyApi(makeDeps());
    const { res, out } = makeRes();
    await handle(makeReq('/__runhq-preview/state?for=job_old'), res, 3100, MEMBER);
    const { status, body } = out() as { status: number; body: Record<string, any> };
    expect(status).toBe(200);
    expect(body.current).toMatchObject({ jobId: 'job_cur', branch: 'ticket-cur', startedByName: 'Ada', ticket: { title: 'Ticket job_cur' } });
    expect(body.watchersCount).toBe(2);
    // Titled ending — the branch id only appears when no title resolves.
    expect(body.lastEnded).toMatchObject({ jobId: 'job_old', ticketTitle: 'Ticket job_old', detail: '\u201cTicket job_old\u201d was stopped', endedSuffix: ' was stopped' });
    expect(body.expected).toMatchObject({ jobId: 'job_old', known: true, isCurrent: false, ticketTitle: 'Ticket job_old' });
  });

  it('GET state marks the intent current when the occupant IS the expected job', async () => {
    const handle = createPreviewOccupancyApi(makeDeps());
    const { res, out } = makeRes();
    await handle(makeReq('/__runhq-preview/state?for=job_cur'), res, 3100, MEMBER);
    expect((out().body as Record<string, any>).expected.isCurrent).toBe(true);
  });

  it('exposes NO mutating endpoint on the preview origin — takeover falls through', async () => {
    // The previewed app itself runs on this origin with the viewer's cookies;
    // a cookie-authed mutation here would be tenant-fireable CSRF. The old
    // /takeover path must not be handled at all.
    const deps = makeDeps();
    const handle = createPreviewOccupancyApi(deps);
    const { res } = makeRes();
    expect(await handle(makeReq('/__runhq-preview/takeover', 'POST', { jobId: 'job_old' }), res, 3100, MEMBER)).toBe(false);
  });

  it('hands the visitor a deep link into the app for take-over instead', async () => {
    const handle = createPreviewOccupancyApi(makeDeps());
    const { res, out } = makeRes();
    await handle(makeReq('/__runhq-preview/state?for=job_old'), res, 3100, MEMBER);
    expect((out().body as Record<string, any>).expected.openUrl)
      .toBe('https://app/server/srv/project/proj_1/jobs/job_old');
  });

  it('rejects non-GET methods on state', async () => {
    const handle = createPreviewOccupancyApi(makeDeps());
    const { res, out } = makeRes();
    await handle(makeReq('/__runhq-preview/state', 'POST'), res, 3100, MEMBER);
    expect(out().status).toBe(405);
  });
});

describe('buildPreviewGonePage', () => {
  it('tells a MEMBER what ended, why, and who started it — HTML-escaped', () => {
    const page = buildPreviewGonePage(
      { kind: 'ended', ended: { ...ENDED, branch: 'x<script>', startedByName: 'A<b>' }, ticketTitle: null },
      true,
    );
    expect(page).toContain('x&lt;script&gt;');
    expect(page).toContain('A&lt;b&gt;');
    expect(page).toContain('was stopped');
    expect(page).not.toContain('<script>');
  });

  it('prefers the ticket TITLE over the branch id when known', () => {
    const page = buildPreviewGonePage(
      { kind: 'ended', ended: ENDED, ticketTitle: 'Fix seller ID dedupe in weekly scan' },
      true,
    );
    expect(page).toContain('Fix seller ID dedupe in weekly scan');
    expect(page).not.toContain('ticket-old');
  });

  it('describes a CRASHED current occupant as its own story, not a stale ending', () => {
    const page = buildPreviewGonePage(
      { kind: 'crashed', branch: 'ticket-cur', ticketTitle: null, startedByName: 'Ada' },
      true,
    );
    expect(page).toContain('ticket-cur');
    expect(page).toContain('isn’t responding');
    expect(page).toContain('Ada');
    expect(page).not.toContain('was stopped');
  });

  it('gives an anonymous visitor the generic sentence only', () => {
    for (const ctx of [
      { kind: 'ended' as const, ended: ENDED, ticketTitle: 'Fix seller dedupe' },
      { kind: 'crashed' as const, branch: 'ticket-cur', ticketTitle: 'Fix seller dedupe', startedByName: 'Ada' },
    ]) {
      const page = buildPreviewGonePage(ctx, false);
      expect(page).not.toContain('ticket-');
      expect(page).not.toContain('Ada');
      expect(page).not.toContain('Alice');
      expect(page).not.toContain('Fix seller dedupe');
      expect(page).toContain('isn’t running');
    }
  });
});
