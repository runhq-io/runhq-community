import { describe, expect, it } from 'vitest';
import { createAnthropicAccountApi, parseProfile, parseUsage } from './anthropicAccountApi.js';

// Shapes as answered live on 2026-10-24 (Claude Code 2.1.308's endpoints), trimmed.
const LIVE_USAGE = {
  five_hour: { utilization: 13.0, resets_at: '2026-10-24T10:50:00.373517+00:00' },
  seven_day: { utilization: 88.0, resets_at: '2026-10-26T23:00:00.373536+00:00' },
  seven_day_opus: null,
  seven_day_sonnet: null,
  limits: [
    { kind: 'session', group: 'session', percent: 13, severity: 'normal', resets_at: '2026-10-24T10:50:00.373517+00:00', scope: null, is_active: false },
    { kind: 'weekly_all', group: 'weekly', percent: 88, severity: 'warning', resets_at: '2026-10-26T23:00:00.373536+00:00', scope: null, is_active: true },
    { kind: 'weekly_scoped', group: 'weekly', percent: 0, severity: 'normal', resets_at: '2026-10-26T23:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false },
  ],
};

const LIVE_PROFILE = {
  account: { uuid: 'acc-1', full_name: 'Admin Person', display_name: 'Admin', email: 'admin@example.com', has_claude_max: true },
  organization: { uuid: 'org-1', name: "admin@example.com's Organization", organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
};

describe('parseUsage', () => {
  it('reads the server-supplied limits list, naming per-model windows', () => {
    expect(parseUsage(LIVE_USAGE)).toEqual([
      { kind: 'session', label: 'Session', percent: 13, resetsAt: '2026-10-24T10:50:00.373517+00:00' },
      { kind: 'weekly', label: 'Weekly', percent: 88, resetsAt: '2026-10-26T23:00:00.373536+00:00' },
      { kind: 'weekly_scoped', label: 'Weekly · Fable', percent: 0, resetsAt: '2026-10-26T23:00:00+00:00' },
    ]);
  });

  it('falls back to the fixed windows when there is no limits list', () => {
    const { limits: _omit, ...legacy } = LIVE_USAGE;
    expect(parseUsage(legacy)).toEqual([
      { kind: 'session', label: 'Session', percent: 13, resetsAt: '2026-10-24T10:50:00.373517+00:00' },
      { kind: 'weekly', label: 'Weekly', percent: 88, resetsAt: '2026-10-26T23:00:00.373536+00:00' },
    ]);
  });

  it('skips limit kinds it does not know rather than guessing, and clamps percentages', () => {
    expect(parseUsage({ limits: [{ kind: 'mystery', percent: 50 }, { kind: 'session', percent: 140, resets_at: null }] })).toEqual([
      { kind: 'session', label: 'Session', percent: 100, resetsAt: null },
    ]);
  });
});

describe('parseProfile', () => {
  it('reads who the sign-in is', () => {
    expect(parseProfile(LIVE_PROFILE)).toEqual({
      accountUuid: 'acc-1',
      organizationUuid: 'org-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      organizationName: "admin@example.com's Organization",
      organizationType: 'claude_max',
      rateLimitTier: 'default_claude_max_20x',
    });
  });

  it('refuses a shape without account, org and email', () => {
    expect(parseProfile({ account: { uuid: 'a' } })).toBeNull();
  });
});

describe('createAnthropicAccountApi', () => {
  const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    async () => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body });

  it('sends the access token with the OAuth beta to api.anthropic.com only', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const api = createAnthropicAccountApi({
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return respond(200, LIVE_USAGE)();
      },
    });
    const result = await api.usage('tok-1');
    expect(result.kind).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(seen[0].headers.Authorization).toBe('Bearer tok-1');
    expect(seen[0].headers['anthropic-beta']).toBe('oauth-2025-04-20');
  });

  it('tells a refused token from a rate limit from an outage', async () => {
    expect(await createAnthropicAccountApi({ fetch: respond(401, {}) }).usage('t')).toEqual({ kind: 'unauthorized', status: 401 });
    expect(await createAnthropicAccountApi({ fetch: respond(429, {}, { 'retry-after': '30' }) }).usage('t')).toEqual({ kind: 'rate_limited', retryAfterMs: 30_000 });
    expect((await createAnthropicAccountApi({ fetch: respond(500, {}) }).usage('t')).kind).toBe('error');
    const unreachable = createAnthropicAccountApi({ fetch: async () => { throw new Error('ECONNRESET'); } });
    expect(await unreachable.profile('t')).toEqual({ kind: 'error', message: 'Could not reach Anthropic: ECONNRESET' });
  });
});
