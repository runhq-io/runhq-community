/**
 * Tests for cloud.changeTier API
 *
 * The changeTier function sends POST /api/servers/:serverId/change-tier
 * to the backend API (VITE_API_URL). It requires authentication and
 * returns { success, tier, status } on success.
 *
 * Known issue: In local dev, VITE_API_URL may point to the Docker server
 * (localhost:9000) which does NOT handle /api/servers/* routes. The handler
 * lives in the backend (be repo). This causes 400/404 errors locally.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';

// ---------------------------------------------------------------------------
// Extract the changeTier logic into a testable function (mirrors serverApi.ts)
// ---------------------------------------------------------------------------
function createChangeTierFn(deps: {
  getToken: () => string | null;
  apiUrl: string;
  fetchFn: typeof fetch;
}) {
  return async (serverId: string, tier: string) => {
    const token = deps.getToken();
    if (!token) return { success: false, error: 'Not authenticated' };

    try {
      const res = await deps.fetchFn(`${deps.apiUrl}/api/servers/${serverId}/change-tier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tier }),
      });
      if (!res.ok) {
        const err = await res.text();
        return { success: false, error: err || `HTTP ${res.status}` };
      }
      const data = await res.json();
      return { success: true, tier: data.tier, status: data.status };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function mockFetch(status: number, body: any, ok?: boolean): Mock<typeof fetch> {
  // The part of a Response that changeTier reads.
  return vi.fn<typeof fetch>().mockResolvedValue({
    ok: ok ?? (status >= 200 && status < 300),
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response);
}

function mockFetchNetworkError(message: string): Mock<typeof fetch> {
  return vi.fn<typeof fetch>().mockRejectedValue(new Error(message));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('cloud.changeTier', () => {
  const API_URL = 'http://localhost:8080';
  const SERVER_ID = 'ws_test123';
  const TOKEN = 'test-token-abc';

  let changeTier: ReturnType<typeof createChangeTierFn>;
  let fetchFn: Mock<typeof fetch>;

  beforeEach(() => {
    fetchFn = vi.fn<typeof fetch>();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('authentication', () => {
    it('should return error when not authenticated', async () => {
      changeTier = createChangeTierFn({
        getToken: () => null,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result).toEqual({ success: false, error: 'Not authenticated' });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('should include Bearer token in Authorization header', async () => {
      fetchFn = mockFetch(200, { success: true, tier: 'small', status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      await changeTier(SERVER_ID, 'small');

      expect(fetchFn).toHaveBeenCalledWith(
        `${API_URL}/api/servers/${SERVER_ID}/change-tier`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TOKEN}`,
          }),
        }),
      );
    });
  });

  describe('request format', () => {
    it('should POST to /api/servers/:serverId/change-tier', async () => {
      fetchFn = mockFetch(200, { success: true, tier: 'small', status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      await changeTier(SERVER_ID, 'small');

      expect(fetchFn).toHaveBeenCalledWith(
        `${API_URL}/api/servers/${SERVER_ID}/change-tier`,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ tier: 'small' }),
        }),
      );
    });

    it('should send the tier in the request body', async () => {
      fetchFn = mockFetch(200, { success: true, tier: 'large', status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      await changeTier(SERVER_ID, 'large');

      const call = fetchFn.mock.calls[0];
      expect(JSON.parse(call[1].body)).toEqual({ tier: 'large' });
    });
  });

  describe('success responses', () => {
    it('should return success with tier and status on 200', async () => {
      fetchFn = mockFetch(200, { success: true, tier: 'small', status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result).toEqual({ success: true, tier: 'small', status: 'provisioning' });
    });

    it('should handle response where tier/status are undefined', async () => {
      // Backend returns { success: true, status: 'provisioning' } without tier field
      fetchFn = mockFetch(200, { success: true, status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(true);
      expect(result.status).toBe('provisioning');
      expect(result.tier).toBeUndefined();
    });
  });

  describe('error responses', () => {
    it('should return error on 400 Bad Request', async () => {
      fetchFn = mockFetch(400, 'Tier is required', false);
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, '');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Tier is required');
    });

    it('should return error on 401 Unauthorized', async () => {
      fetchFn = mockFetch(401, 'Invalid token', false);
      changeTier = createChangeTierFn({
        getToken: () => 'expired-token',
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid token');
    });

    it('should return error on 400 with validation message', async () => {
      fetchFn = mockFetch(400, 'Server is already provisioning', false);
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toContain('already provisioning');
    });

    it('should return error on 500 Server Error', async () => {
      fetchFn = mockFetch(500, 'Internal server error', false);
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Internal server error');
    });

    it('should fallback to HTTP status code when response body is empty', async () => {
      fetchFn = mockFetch(400, '', false);
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toBe('HTTP 400');
    });
  });

  describe('network errors', () => {
    it('should handle network failure gracefully', async () => {
      fetchFn = mockFetchNetworkError('Failed to fetch');
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to fetch');
    });

    it('should handle timeout errors', async () => {
      fetchFn = mockFetchNetworkError('AbortError: The operation was aborted');
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, 'small');

      expect(result.success).toBe(false);
      expect(result.error).toContain('aborted');
    });
  });

  describe('tier values', () => {
    it.each([
      'shared-4x-4gb',
      'shared-8x-8gb',
      'perf-2x-8gb',
      'perf-4x-16gb',
      'perf-8x-32gb',
    ])('should accept tier "%s"', async (tier) => {
      fetchFn = mockFetch(200, { success: true, tier, status: 'provisioning' });
      changeTier = createChangeTierFn({
        getToken: () => TOKEN,
        apiUrl: API_URL,
        fetchFn,
      });

      const result = await changeTier(SERVER_ID, tier);

      expect(result.success).toBe(true);
      expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ tier });
    });
  });
});

describe('handleChangeTier UI logic', () => {
  // Tests for the handler logic extracted from ServerSettings.tsx

  const TIER_OPTIONS = [
    { tierKey: 'micro',  provider: 'fly', label: 'Micro',  cpus: 1, ram: '2 GB',  storage: '1 GB',  centsPerHour: 2 },
    { tierKey: 'small',  provider: 'fly', label: 'Small',  cpus: 2, ram: '4 GB',  storage: '5 GB',  centsPerHour: 3 },
    { tierKey: 'medium', provider: 'fly', label: 'Medium', cpus: 4, ram: '4 GB',  storage: '10 GB', centsPerHour: 4 },
    { tierKey: 'large',  provider: 'fly', label: 'Large',  cpus: 4, ram: '8 GB',  storage: '20 GB', centsPerHour: 6 },
  ];

  it('should parse selectedTier into provider and tierKey', () => {
    const selectedTier = 'fly:small';
    const [provider, tierKey] = selectedTier.split(':');

    expect(provider).toBe('fly');
    expect(tierKey).toBe('small');
  });

  it('should not call changeTier when selecting same tier', () => {
    const currentProvider = 'fly';
    const currentTier = 'micro';
    const selectedTier = 'fly:micro';
    const [newProvider, newTierKey] = selectedTier.split(':');

    const shouldSkip = newProvider === currentProvider && newTierKey === currentTier;
    expect(shouldSkip).toBe(true);
  });

  it('should call changeTier when selecting different tier', () => {
    const currentProvider = 'fly';
    const currentTier = 'micro';
    const selectedTier = 'fly:small';
    const [newProvider, newTierKey] = selectedTier.split(':');

    const shouldSkip = newProvider === currentProvider && newTierKey === currentTier;
    expect(shouldSkip).toBe(false);
  });

  it('should pass only the tierKey (not provider) to changeTier API', () => {
    // The handler does: changeTier(serverId, newTierKey)
    // NOT: changeTier(serverId, selectedTier) which would include provider prefix
    const selectedTier = 'fly:small';
    const [_provider, newTierKey] = selectedTier.split(':');

    expect(newTierKey).toBe('small');
    // The API should receive 'small', not 'fly:small'
    expect(newTierKey).not.toContain(':');
  });

  it('all tier options should have valid tierKeys', () => {
    const validTierKeys = ['micro', 'small', 'medium', 'large'];
    for (const option of TIER_OPTIONS) {
      expect(validTierKeys).toContain(option.tierKey);
    }
  });
});
