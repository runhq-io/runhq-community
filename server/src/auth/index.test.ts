import { describe, it, expect, beforeEach } from 'vitest';
import { createAuthService, type AuthService } from './index.js';
import type { Config } from '../config.js';
import type { AuthNetworkContext } from './clientIp.js';
import { generateKeyPairSync } from 'node:crypto';

/** The cloud's server-session signing pair (Ed25519), generated per run: the workspace holds only the public half. */
const { publicKey: publicPem, privateKey: privatePem } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** An ordinary outside client; no restriction applies unless a test adds one. */
const NET: AuthNetworkContext = { clientIp: '203.0.113.7', internal: false };

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test',
    serverName: null,
    authMode: 'none',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
    ...overrides,
  };
}

describe('Auth Service', () => {
  describe('NoAuth (mode: none)', () => {
    let auth: AuthService;

    beforeEach(() => {
      auth = createAuthService(createTestConfig({ authMode: 'none' }));
    });

    it('should have mode set to none', () => {
      expect(auth.mode).toBe('none');
    });

    it('should authenticate without token', async () => {
      const result = await auth.authenticate(undefined, NET);

      expect(result.success).toBe(true);
      expect(result.userId).toBe('local');
    });

    it('should authenticate with any token', async () => {
      const result = await auth.authenticate('any-token', NET);

      expect(result.success).toBe(true);
      expect(result.userId).toBe('local');
    });
  });

  describe('TokenAuth (mode: token)', () => {
    let auth: AuthService;
    const validToken = 'secret-token-123';

    beforeEach(() => {
      auth = createAuthService(createTestConfig({
        authMode: 'token',
        staticToken: validToken,
      }));
    });

    it('should have mode set to token', () => {
      expect(auth.mode).toBe('token');
    });

    it('should authenticate with valid token', async () => {
      const result = await auth.authenticate(validToken, NET);

      expect(result.success).toBe(true);
      expect(result.userId).toBe('token-user');
    });

    it('should reject without token', async () => {
      const result = await auth.authenticate(undefined, NET);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Token required');
    });

    it('should reject invalid token', async () => {
      const result = await auth.authenticate('wrong-token', NET);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid token');
    });

    it('should throw if STATIC_TOKEN not provided', () => {
      expect(() => {
        createAuthService(createTestConfig({ authMode: 'token', staticToken: null }));
      }).toThrow('STATIC_TOKEN required');
    });
  });

  describe('CloudAuth (mode: cloud) — construction', () => {

    it('should have mode set to cloud', () => {
      const auth = createAuthService(createTestConfig({
        authMode: 'cloud',
        cloudApiUrl: 'https://cloud.example.test',
        serverId: 'proj_123',
        serverSessionPublicKey: publicPem,
      }));
      expect(auth.mode).toBe('cloud');
    });

    it('should reject authenticate() without a token', async () => {
      const auth = createAuthService(createTestConfig({
        authMode: 'cloud',
        cloudApiUrl: 'https://cloud.example.test',
        serverId: 'proj_123',
        serverSessionPublicKey: publicPem,
      }));
      const result = await auth.authenticate(undefined, NET);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Token required');
    });

    it('should throw if CLOUD_API_URL not provided', () => {
      expect(() => {
        createAuthService(createTestConfig({ authMode: 'cloud', cloudApiUrl: null, serverSessionPublicKey: publicPem }));
      }).toThrow('CLOUD_API_URL required');
    });

    it('should throw if SERVER_SESSION_PUBLIC_KEY_PEM not provided (fail-fast)', () => {
      // Previous behavior silently fell back to per-request cloud-API calls
      // for public endpoints while failing on internal ones. Now we refuse
      // to start so the misconfiguration is caught immediately.
      expect(() => {
        createAuthService(createTestConfig({
          authMode: 'cloud',
          cloudApiUrl: 'https://cloud.example.test',
          serverSessionPublicKey: null,
        }));
      }).toThrow('SERVER_SESSION_PUBLIC_KEY_PEM required');
    });
  });

  describe('createAuthService', () => {
    it('should throw for unknown auth mode', () => {
      expect(() => {
        createAuthService(createTestConfig({ authMode: 'unknown' as any }));
      }).toThrow('Unknown auth mode');
    });
  });

  /**
   * Asymmetric (EdDSA) verification — the fix for the forgeable-token issue.
   *
   * The workspace holds ONLY the public key; any attempt to sign with material
   * a workspace root user could possibly obtain (e.g. the old shared HMAC
   * secret) must be rejected.
   */
  describe('CloudAuth — EdDSA verification', () => {
    const serverId = 'ws_eddsa_test';
    const otherServerId = 'ws_someone_else';

    async function signEdDSA(payload: Record<string, unknown>): Promise<string> {
      const { SignJWT, importPKCS8 } = await import('jose');
      const key = await importPKCS8(privatePem, 'EdDSA');
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'EdDSA' })
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key);
    }

    async function signHS256(payload: Record<string, unknown>, secret: string): Promise<string> {
      const { SignJWT } = await import('jose');
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(secret));
    }

    function createCloudAuth(overrides: Partial<Config> = {}): AuthService {
      // Intentionally NO serverToken — otherwise CloudAuth waits on a 15s
      // cloud-registration readiness gate that has no bearing on what these
      // tests exercise (local JWT verification).
      return createAuthService(createTestConfig({
        authMode: 'cloud',
        cloudApiUrl: 'https://cloud.example.test',
        serverId,
        serverSessionPublicKey: publicPem,
        ...overrides,
      }));
    }

    it('accepts a valid EdDSA-signed token for this server', async () => {
      const auth = createCloudAuth();
      const token = await signEdDSA({ userId: 'u1', serverId, scope: 'server:connect', serverRole: 'owner' });
      const result = await auth.authenticate(token, NET);
      expect(result.success).toBe(true);
      expect(result.userId).toBe('u1');
      expect(result.isOwner).toBe(true);
    });

    it('rejects an EdDSA-signed token whose serverId claim is for a different workspace', async () => {
      const auth = createCloudAuth();
      const token = await signEdDSA({ userId: 'u1', serverId: otherServerId, scope: 'server:connect' });
      const result = await auth.authenticate(token, NET);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Token not valid for this server');
    });

    it('rejects an EdDSA-signed token with wrong scope', async () => {
      const auth = createCloudAuth();
      const token = await signEdDSA({ userId: 'u1', serverId, scope: 'some:other' });
      const result = await auth.authenticate(token, NET);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid token scope');
    });

    /**
     * Ownership transfer: sessions minted BEFORE the hand-over must die with it.
     *
     * A session JWT is valid for up to 24h and the client reconnects with the
     * one it holds. Without this gate the previous owner's open tab would
     * reconnect to the relaunched machine — still carrying `serverRole:
     * 'owner'` — and keep driving a workspace someone else now pays for. The
     * BE sets SERVER_SESSION_NOT_BEFORE on the machine at accept time; the
     * workspace refuses anything issued earlier, and the client re-mints (which
     * the BE refuses for a non-member).
     */
    describe('SERVER_SESSION_NOT_BEFORE', () => {
      const nowSec = Math.floor(Date.now() / 1000);

      async function signAt(iat: number, payload: Record<string, unknown>): Promise<string> {
        const { SignJWT, importPKCS8 } = await import('jose');
        const key = await importPKCS8(privatePem, 'EdDSA');
        return new SignJWT(payload)
          .setProtectedHeader({ alg: 'EdDSA' })
          .setIssuedAt(iat)
          .setExpirationTime(nowSec + 3600)
          .sign(key);
      }

      it('rejects a token issued before the cutoff, even though its signature and expiry are fine', async () => {
        const auth = createCloudAuth({ sessionNotBefore: nowSec - 60 });
        const token = await signAt(nowSec - 120, { userId: 'old-owner', serverId, scope: 'server:connect', serverRole: 'owner' });
        const result = await auth.authenticate(token, NET);
        expect(result.success).toBe(false);
        expect(result.reason).toBe('invalid');
        expect(result.isOwner).toBeUndefined();
      });

      it('accepts a token issued after the cutoff', async () => {
        const auth = createCloudAuth({ sessionNotBefore: nowSec - 60 });
        const token = await signAt(nowSec - 10, { userId: 'new-owner', serverId, scope: 'server:connect', serverRole: 'owner' });
        const result = await auth.authenticate(token, NET);
        expect(result.success).toBe(true);
        expect(result.isOwner).toBe(true);
      });

      it('rejects a token issued in the SAME SECOND as the cutoff', async () => {
        // `iat` is whole seconds, so "issued at the cutoff" is ambiguous: it
        // covers the entire second the handover happened in, during which the
        // previous owner could still have been minting. The boundary has to
        // fall on the safe side — the legitimate new owner simply re-mints a
        // second later, which their client already does on a refusal.
        const auth = createCloudAuth({ sessionNotBefore: nowSec });
        const token = await signAt(nowSec, { userId: 'old-owner', serverId, scope: 'server:connect', serverRole: 'owner' });
        const result = await auth.authenticate(token, NET);
        expect(result.success).toBe(false);
        expect(result.reason).toBe('invalid');
      });

      it('has no effect when unset', async () => {
        const auth = createCloudAuth({ sessionNotBefore: null });
        const token = await signAt(nowSec - 100_000, { userId: 'u1', serverId, scope: 'server:connect' });
        expect((await auth.authenticate(token, NET)).success).toBe(true);
      });
    });

    /**
     * THE REGRESSION TEST for the reported vulnerability.
     *
     * Before the fix, a workspace root user could read SERVER_SESSION_SECRET
     * from their machine's env and HMAC-sign arbitrary tokens. After the fix,
     * the HS256 path no longer exists on the workspace — any HS256-signed
     * token is rejected by algorithm-header check before verification is
     * even attempted.
     */
    it('rejects an HS256-signed token outright (vulnerability regression)', async () => {
      const auth = createCloudAuth();
      const forged = await signHS256(
        { userId: 'attacker', serverId, scope: 'server:connect', serverRole: 'owner' },
        'whatever-secret-the-attacker-came-up-with',
      );
      const result = await auth.authenticate(forged, NET);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Unsupported JWT algorithm/i);
    });

    it('rejects a token with an unsupported alg (e.g. RS256)', async () => {
      const auth = createCloudAuth();
      // Hand-forge a token with alg=RS256 (signature value doesn't matter;
      // we should reject before attempting to verify it).
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({
        userId: 'u1', serverId, scope: 'server:connect',
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
      })).toString('base64url');
      const token = `${header}.${body}.AAAA`;
      const result = await auth.authenticate(token, NET);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Unsupported|algorithm/i);
    });

    it('rejects a token with alg=none', async () => {
      const auth = createCloudAuth();
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({
        userId: 'u1', serverId, scope: 'server:connect',
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
      })).toString('base64url');
      const token = `${header}.${body}.`;
      const result = await auth.authenticate(token, NET);
      expect(result.success).toBe(false);
    });

    it('verifyServerSessionJwt exposes the same check for internal handlers', async () => {
      const auth = createCloudAuth();
      expect(auth.verifyServerSessionJwt).toBeTypeOf('function');
      const token = await signEdDSA({ userId: 'u1', serverId, scope: 'server:connect' });
      const ok = await auth.verifyServerSessionJwt!(token, NET);
      expect(ok.success).toBe(true);

      const wrong = await signEdDSA({ userId: 'u1', serverId: otherServerId, scope: 'server:connect' });
      const bad = await auth.verifyServerSessionJwt!(wrong, NET);
      expect(bad.success).toBe(false);
      expect(bad.error).toBe('Token not valid for this server');
    });
  });
});

describe('knownServerId — the identity the preview proxy compares session JWTs against', () => {

  it('NoAuth knows the configured serverId', () => {
    const auth = createAuthService(createTestConfig({ authMode: 'none', serverId: 'ws_local' }));
    expect(auth.knownServerId?.()).toBe('ws_local');
  });

  it('TokenAuth has no workspace identity to offer', () => {
    const auth = createAuthService(createTestConfig({ authMode: 'token', staticToken: 's' }));
    expect(auth.knownServerId).toBeUndefined();
  });

  it('CloudAuth that will not register knows its serverId immediately', () => {
    const auth = createAuthService(createTestConfig({
      authMode: 'cloud', cloudApiUrl: 'https://cloud.example.test', serverId: 'ws_cfg', serverSessionPublicKey: publicPem,
    }));
    expect(auth.knownServerId?.()).toBe('ws_cfg');
  });

  it('CloudAuth that WILL register withholds the placeholder until registration answers', () => {
    const auth = createAuthService(createTestConfig({
      authMode: 'cloud', cloudApiUrl: 'https://cloud.example.test', serverId: 'ws_placeholder',
      serverSessionPublicKey: publicPem, serverToken: 'wst_x',
    }));
    // Same gate `authenticate()` waits on: a JWT for our REAL id would read as
    // foreign against the placeholder, and be forwarded to tenant code.
    expect(auth.knownServerId?.()).toBeNull();
    auth.updateServerId?.('ws_real');
    expect(auth.knownServerId?.()).toBe('ws_real');
  });
});
