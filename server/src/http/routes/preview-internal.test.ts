import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { Readable } from 'node:stream';
import { probePort, createPreviewInternalRouter, type TerminalManagerForPreview } from './preview-internal.js';
import {
  signPreviewSessionToken,
  verifyPreviewSessionToken,
} from '../../services/preview/previewSessionToken.js';
import { verifySignature } from '../../workflow/security/hmac.js';
import { ChannelStartTracker } from '../../services/ChannelStartTracker.js';

// ---------------------------------------------------------------------------
// probePort
// ---------------------------------------------------------------------------

describe('probePort', () => {
  it('returns false when nothing is listening on the port', async () => {
    // Grab an ephemeral port, then immediately close it so nothing listens.
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as net.AddressInfo;
        srv.close((err) => {
          if (err) reject(err);
          else resolve(addr.port);
        });
      });
    });

    const result = await probePort(port);
    expect(result).toBe(false);
  });

  it('returns true when a server is listening on the port', async () => {
    const srv = http.createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as net.AddressInfo).port;

    try {
      const result = await probePort(port);
      expect(result).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        srv.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// POST /__preview/start-channel
// ---------------------------------------------------------------------------

// Minimal fake request/response helpers

function fakeReq(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): any {
  const payload = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
  const readable = Readable.from([payload]);
  return Object.assign(readable, {
    method,
    url: path,
    headers: { host: 'localhost', authorization: 'Bearer x', ...headers },
  });
}

function fakeRes() {
  const chunks: string[] = [];
  const res = {
    statusCode: 0,
    _headers: {} as Record<string, string>,
    writeHead(code: number, headers?: Record<string, string>) {
      this.statusCode = code;
      Object.assign(this._headers, headers ?? {});
    },
    setHeader(k: string, v: string) {
      this._headers[k.toLowerCase()] = v;
    },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      this.ended = true;
    },
    get body() {
      return chunks.join('');
    },
    ended: false,
  };
  return res;
}

const okAuth = {
  networkRefusal: () => null, authenticate: async () => ({
    success: true,
    // Mirrors the real AuthResult: identity is top-level, not under `payload`.
    userId: 'u1',
    userName: 'User One',
    isOwner: true,
    payload: { serverId: 's1', userId: 'u1', scope: 'server:connect' },
  }),
} as any;

describe('POST /__preview/start-channel', () => {
  let tracker: ChannelStartTracker;
  let writeStub: Mock<TerminalManagerForPreview['write']>;
  let createSessionStub: Mock<TerminalManagerForPreview['createSession']>;
  let getSessionsStub: Mock<TerminalManagerForPreview['getSessionsForAgent']>;
  let closeStub: Mock<TerminalManagerForPreview['close']>;

  beforeEach(() => {
    tracker = new ChannelStartTracker();
    writeStub = vi.fn();
    // Each createSession returns a unique id so the test can assert per-command tagging.
    let nextId = 1;
    createSessionStub = vi.fn(() => `sess_${nextId++}`);
    getSessionsStub = vi.fn().mockReturnValue([]);
    closeStub = vi.fn();
  });

  function makeDeps(channelServiceGet: (id: string) => unknown) {
    return {
      auth: okAuth,
      tracker,
      channelService: { get: channelServiceGet as any },
      terminalManager: {
        getSessionsForAgent: getSessionsStub,
        createSession: createSessionStub,
        write: writeStub,
        close: closeStub,
      },
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: { list: () => [] } as any,
      previewDomain: '',
    };
  }

  it('first call spawns one session per configured command', async () => {
    const deps = makeDeps((id: string) =>
      id === 'ch_a'
        ? {
            id: 'ch_a',
            agentConfig: {
              previewStartCommands: [
                { id: 'c1', name: 'Frontend', command: 'npm run dev' },
                { id: 'c2', command: 'npm run backend' },
              ],
            },
          }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const req = fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a' });
    const res = fakeRes();
    const handled = await handler(req as any, res as any);

    expect(handled).toBe(true);
    expect(createSessionStub).toHaveBeenCalledTimes(2);
    expect(createSessionStub).toHaveBeenNthCalledWith(1, 'ch_a', {
      cwd: undefined,
      source: 'preview-gateway',
      label: 'Frontend',
      commandId: 'c1',
    });
    expect(createSessionStub).toHaveBeenNthCalledWith(2, 'ch_a', {
      cwd: undefined,
      source: 'preview-gateway',
      label: undefined,
      commandId: 'c2',
    });
    expect(writeStub).toHaveBeenNthCalledWith(1, 'sess_1', 'npm run dev\r');
    expect(writeStub).toHaveBeenNthCalledWith(2, 'sess_2', 'npm run backend\r');

    const body = JSON.parse(res.body);
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions[0]).toMatchObject({
      commandId: 'c1',
      terminalSessionId: 'sess_1',
      name: 'Frontend',
      started: true,
      alreadyStarted: false,
    });
    expect(body.sessions[1]).toMatchObject({
      commandId: 'c2',
      terminalSessionId: 'sess_2',
      started: true,
      alreadyStarted: false,
    });
    expect(tracker.wasStarted('ch_a', 'c1')).toBe(true);
    expect(tracker.wasStarted('ch_a', 'c2')).toBe(true);
  });

  it('second call returns alreadyStarted for each command (idempotent)', async () => {
    // Simulate existing tagged sessions on the second call.
    let callCount = 0;
    getSessionsStub.mockImplementation(() => {
      callCount++;
      if (callCount === 1) return []; // first reconcile: nothing exists
      // second reconcile: sessions from first call are present
      return [
        { id: 'sess_1', commandId: 'c1' },
        { id: 'sess_2', commandId: 'c2' },
      ];
    });

    const deps = makeDeps((id: string) =>
      id === 'ch_a'
        ? {
            id: 'ch_a',
            agentConfig: {
              previewStartCommands: [
                { id: 'c1', command: 'npm run dev' },
                { id: 'c2', command: 'npm run backend' },
              ],
            },
          }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    // First call
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a' }) as any,
      fakeRes() as any,
    );

    writeStub.mockClear();
    createSessionStub.mockClear();

    // Second call
    const res2 = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a' }) as any,
      res2 as any,
    );

    expect(createSessionStub).not.toHaveBeenCalled();
    expect(writeStub).not.toHaveBeenCalled();
    const body = JSON.parse(res2.body);
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.every((s: any) => s.alreadyStarted === true)).toBe(true);
  });

  it('force=true closes existing preview-gateway sessions and respawns', async () => {
    const deps = makeDeps((id: string) =>
      id === 'ch_a'
        ? {
            id: 'ch_a',
            agentConfig: {
              previewStartCommands: [
                { id: 'c1', command: 'npm run dev' },
                { id: 'c2', command: 'npm run backend' },
              ],
            },
          }
        : null,
    );
    // After force-close, the reconciler re-reads sessions; stub to return only the user session.
    let sessionsCall = 0;
    getSessionsStub.mockImplementation(() => {
      sessionsCall++;
      if (sessionsCall === 1) {
        return [
          { id: 'sess_old_1', commandId: 'c1' },
          { id: 'sess_old_2', commandId: 'c2' },
          { id: 'sess_user' },
        ];
      }
      // After close(), only the user-created session remains.
      return [{ id: 'sess_user' }];
    });
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a', force: true }) as any,
      res as any,
    );

    // Both preview-gateway sessions closed; user session left alone.
    expect(closeStub).toHaveBeenCalledTimes(2);
    expect(closeStub).toHaveBeenCalledWith('sess_old_1');
    expect(closeStub).toHaveBeenCalledWith('sess_old_2');
    expect(closeStub).not.toHaveBeenCalledWith('sess_user');

    // Both commands respawned.
    expect(createSessionStub).toHaveBeenCalledTimes(2);
    const body = JSON.parse(res.body);
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.every((s: any) => s.started === true)).toBe(true);
  });

  it('404 when channel missing', async () => {
    const deps = makeDeps(() => null);
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_missing' }) as any,
      res as any,
    );

    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Channel not found' });
  });

  it('404 when channel has no commands configured', async () => {
    const deps = makeDeps((id: string) =>
      id === 'ch_b' ? { id: 'ch_b', agentConfig: {} } : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_b' }) as any,
      res as any,
    );

    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Channel has no startingCommand' });
  });

  it('400 when body missing channelId', async () => {
    const deps = makeDeps(() => null);
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(fakeReq('POST', '/__preview/start-channel', {}) as any, res as any);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'channelId required' });
  });

  it('falls back to legacy previewStartCommand as a single-entry list', async () => {
    const deps = makeDeps((id: string) =>
      id === 'ch_legacy'
        ? {
            id: 'ch_legacy',
            agentConfig: { previewStartCommand: 'npm run dev' },
          }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_legacy' }) as any,
      res as any,
    );

    expect(createSessionStub).toHaveBeenCalledOnce();
    expect(writeStub).toHaveBeenCalledWith('sess_1', 'npm run dev\r');
    const body = JSON.parse(res.body);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].commandId).toBe('legacy:ch_legacy');
  });

  it('falls back to legacy agent startingCommand when no preview commands are configured', async () => {
    const deps = makeDeps((id: string) =>
      id === 'ch_agent'
        ? { id: 'ch_agent', agentConfig: { startingCommand: 'claude' } }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_agent' }) as any,
      res as any,
    );

    expect(res.statusCode).toBe(200);
    expect(createSessionStub).toHaveBeenCalledOnce();
    expect(writeStub).toHaveBeenCalledWith('sess_1', 'claude\r');
  });

  it('400 on malformed JSON body', async () => {
    const deps = makeDeps(() => null);
    const handler = createPreviewInternalRouter(deps);

    // Construct a request with a body that is not valid JSON.
    const raw = Buffer.from('{not json');
    const readable = Readable.from([raw]);
    const req: any = Object.assign(readable, {
      method: 'POST',
      url: '/__preview/start-channel',
      headers: { host: 'localhost', authorization: 'Bearer x' },
    });

    const res = fakeRes();
    await handler(req, res as any);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Invalid JSON body' });
  });

  it('400 when channelId is not a string', async () => {
    const deps = makeDeps(() => null);
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 42 }) as any,
      res as any,
    );

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'channelId required' });
  });

  it('force=true with no tagged sessions does not call close() but still spawns', async () => {
    // Only a user-created session exists (no commandId).
    getSessionsStub.mockReturnValue([{ id: 'sess_user' }]);

    const deps = makeDeps((id: string) =>
      id === 'ch_a'
        ? {
            id: 'ch_a',
            agentConfig: {
              previewStartCommands: [
                { id: 'c1', command: 'npm run dev' },
              ],
            },
          }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a', force: true }) as any,
      res as any,
    );

    expect(closeStub).not.toHaveBeenCalled();
    expect(createSessionStub).toHaveBeenCalledOnce();
    const body = JSON.parse(res.body);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].started).toBe(true);
  });

  it('adopts existing tagged sessions on first call (e.g. orphaned from restart)', async () => {
    // Sessions already exist with matching commandIds — first request, nothing to spawn.
    getSessionsStub.mockReturnValue([
      { id: 'sess_orphan_1', commandId: 'c1' },
      { id: 'sess_orphan_2', commandId: 'c2' },
    ]);

    const deps = makeDeps((id: string) =>
      id === 'ch_a'
        ? {
            id: 'ch_a',
            agentConfig: {
              previewStartCommands: [
                { id: 'c1', command: 'npm run dev' },
                { id: 'c2', command: 'npm run backend' },
              ],
            },
          }
        : null,
    );
    const handler = createPreviewInternalRouter(deps);

    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/start-channel', { channelId: 'ch_a' }) as any,
      res as any,
    );

    expect(createSessionStub).not.toHaveBeenCalled();
    expect(writeStub).not.toHaveBeenCalled();
    const body = JSON.parse(res.body);
    expect(body.sessions).toMatchObject([
      { commandId: 'c1', terminalSessionId: 'sess_orphan_1', alreadyStarted: true },
      { commandId: 'c2', terminalSessionId: 'sess_orphan_2', alreadyStarted: true },
    ]);
  });
});

// ---------------------------------------------------------------------------
// POST /__preview/config-invalidate
// ---------------------------------------------------------------------------

describe('POST /__preview/config-invalidate', () => {
  function makeDeps() {
    return {
      auth: okAuth,
      tracker: new ChannelStartTracker(),
      channelService: { get: () => null } as any,
      terminalManager: {
        getSessionsForAgent: () => [],
        createSession: () => '',
        write: () => {},
        close: () => {},
      },
      serverId: 's1',
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: { list: () => [] } as any,
      previewDomain: '',
    };
  }

  it('returns 200 with JSON body so fetchFromServer.json() does not throw', async () => {
    const handler = createPreviewInternalRouter(makeDeps());
    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/config-invalidate', { kind: 'widget' }) as any,
      res as any,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ success: true });
  });

  it('requires Bearer auth', async () => {
    const deps = { ...makeDeps(), auth: { networkRefusal: () => null, authenticate: async () => ({ success: false }) } as any };
    const handler = createPreviewInternalRouter(deps);
    const res = fakeRes();
    await handler(
      fakeReq('POST', '/__preview/config-invalidate', { kind: 'widget' }) as any,
      res as any,
    );
    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// GET /__preview/widget-bootstrap
// ---------------------------------------------------------------------------

/** Stands in for deriveSharedKey(SERVER_TOKEN) / servers.token_hash. */
const KEY = 'f'.repeat(64);

describe('GET /__preview/widget-bootstrap', () => {
  /** A jobService stub that resolves port 3000 → 'proj-test'. */
  const stubJobService = {
    listActive: () => [
      { id: 'j1', previewPort: 3000, projectId: 'proj-test', archivedAt: null, updatedAt: 1 },
    ],
  } as any;

  function makeDeps(overrides: Partial<{
    cloudApiUrl: string | null;
    serverId: string | null;
    auth: any;
    jobService: any;
    projectService: any;
    previewDomain: string;
    sharedKey: string | null;
    verifyPreviewSessionToken: ((token: string) => any) | undefined;
  }> = {}) {
    return {
      auth: okAuth,
      tracker: new ChannelStartTracker(),
      channelService: { get: () => null } as any,
      terminalManager: {
        getSessionsForAgent: () => [],
        createSession: () => '',
        write: () => {},
        close: () => {},
      },
      cloudApiUrl: 'https://api.example.com',
      serverId: 's1',
      sharedKey: KEY,
      // The real hook, driving the real token verifier — a preview-scoped
      // cookie is the ONLY credential the modern preview path has.
      verifyPreviewSessionToken: (token: string) =>
        verifyPreviewSessionToken(KEY, token, Date.now()),
      // Default: no active jobs → projectId resolves to null (fail-closed).
      // Override with stubJobService for tests that need to reach the upstream.
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: { list: () => [] } as any,
      previewDomain: '',
      ...overrides,
    };
  }

  /** A live preview-scoped cookie value for `userId`. */
  function previewCookie(userId: string): string {
    return signPreviewSessionToken(KEY, {
      userId,
      userName: 'Claimed Name',
      isOwner: false,
      expMs: Date.now() + 60_000,
    });
  }

  /** fakeReq for a request that comes from a valid preview subdomain host.
   *  Uses port 3000 which stubJobService maps to 'proj-test'. */
  function fakePreviewReq(headers: Record<string, string> = {}) {
    return fakeReq('GET', '/__preview/widget-bootstrap', undefined, {
      host: '3000-machine1.preview.test',
      ...headers,
    });
  }

  it('returns 503 when cloudApiUrl is not configured', async () => {
    const handler = createPreviewInternalRouter(makeDeps({ cloudApiUrl: null }));
    const req = fakeReq('GET', '/__preview/widget-bootstrap', undefined, {
      cookie: 'preview_token=xyz',
    });
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(503);
  });

  it('returns 401 when preview_token cookie is missing', async () => {
    const handler = createPreviewInternalRouter(makeDeps());
    const req = fakeReq('GET', '/__preview/widget-bootstrap');
    // no cookie header
    req.headers = { host: 'localhost' };
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Missing preview_token' });
  });

  it('returns 401 when preview_token cookie is invalid', async () => {
    const handler = createPreviewInternalRouter(
      makeDeps({ auth: { networkRefusal: () => null, authenticate: async () => ({ success: false }) } }),
    );
    const req = fakeReq('GET', '/__preview/widget-bootstrap', undefined, {
      cookie: 'preview_token=bogus',
    });
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Invalid preview_token' });
  });

  it('serves a preview-scoped cookie a real bootstrap (no longer a 503 bail-out)', async () => {
    // A `rhqpv1.` preview token is what EVERY preview session's cookie now
    // holds. It cannot authenticate to the cloud API — so the workspace
    // establishes the user from the token's own claims and signs an assertion
    // instead of forwarding anything.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ widgetToken: 'tok', config: { projectSlug: 'p' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const handler = createPreviewInternalRouter(makeDeps({
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: `preview_token=${previewCookie('u-preview')}` });
    const res = fakeRes();
    await handler(req as any, res as any);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ widgetToken: 'tok', config: { projectSlug: 'p' } });
    // The acting user is the one the preview token claims — established here,
    // relayed as an assertion.
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      serverId: 's1',
      projectId: 'proj-test',
      userId: 'u-preview',
    });
    fetchSpy.mockRestore();
  });

  it('rejects a preview-scoped cookie this workspace did not sign', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const handler = createPreviewInternalRouter(makeDeps({
      auth: { networkRefusal: () => null, authenticate: async () => ({ success: false }) } as any,
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const forged = signPreviewSessionToken('a-different-workspaces-key', {
      userId: 'u-attacker', userName: null, isOwner: false, expMs: Date.now() + 60_000,
    });
    const req = fakePreviewReq({ cookie: `preview_token=${forged}` });
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('returns 503 with no shared key (no SERVER_TOKEN) instead of an unauthenticatable call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const handler = createPreviewInternalRouter(makeDeps({
      sharedKey: null,
      verifyPreviewSessionToken: undefined,
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: 'preview_token=valid' });
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Preview widget bootstrap unavailable' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('returns 404 when neither a job nor a project claims the preview port (fail-closed)', async () => {
    // No jobs AND no project owns the port → projectId is null → no widget
    const handler = createPreviewInternalRouter(makeDeps({
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: { list: () => [] } as any,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: 'preview_token=valid' });
    const res = fakeRes();
    await handler(req as any, res as any);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'No widget for this preview' });
  });

  it('bootstraps a MAIN dev-server preview that no job claims, via the owning project', async () => {
    // The reported bug: the preview is the project's own dev server, so no job
    // holds port 3000 and resolution used to fail closed with a 404.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ widgetToken: 'tok', config: { projectSlug: 'p' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const handler = createPreviewInternalRouter(makeDeps({
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: {
        list: () => [{ id: 'proj-main', previewMode: 'slot', previewBasePort: 3000, tabs: null }],
      } as any,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: `preview_token=${previewCookie('u-main')}` });
    const res = fakeRes();
    await handler(req as any, res as any);

    expect(res.statusCode).toBe(200);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toMatchObject({ projectId: 'proj-main' });
    fetchSpy.mockRestore();
  });

  it('relays upstream response status and body when cloud API returns 200', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ widgetToken: 'tok', config: { projectSlug: 'p' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const handler = createPreviewInternalRouter(makeDeps({
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: 'preview_token=valid' });
    const res = fakeRes();
    await handler(req as any, res as any);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ widgetToken: 'tok', config: { projectSlug: 'p' } });
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'https://api.example.com/api/servers/s1/preview/widget-bootstrap',
    );
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(init.method).toBe('POST');
    // The browser's credential is NEVER forwarded — the workspace signs an
    // assertion of the identity it established locally instead.
    expect(headers.Authorization).toBeUndefined();
    expect(init.body).toBe(
      JSON.stringify({ serverId: 's1', projectId: 'proj-test', userId: 'u1' }),
    );
    expect(
      verifySignature(KEY, headers['x-runhq-timestamp'], init.body as string, headers['x-runhq-signature']),
    ).toBe(true);
    fetchSpy.mockRestore();
  });

  it('does not accept a signature made with another workspace key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const handler = createPreviewInternalRouter(makeDeps({
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    await handler(fakePreviewReq({ cookie: 'preview_token=valid' }) as any, fakeRes() as any);
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(
      verifySignature('someone-elses-key', headers['x-runhq-timestamp'], init.body as string, headers['x-runhq-signature']),
    ).toBe(false);
    fetchSpy.mockRestore();
  });

  it('relays upstream 404 through to the browser', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Widget auto-inject not enabled' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const handler = createPreviewInternalRouter(makeDeps({
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: 'preview_token=valid' });
    const res = fakeRes();
    await handler(req as any, res as any);

    expect(res.statusCode).toBe(404);
    fetchSpy.mockRestore();
  });

  it('returns 502 when the cloud API fetch throws', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));

    const handler = createPreviewInternalRouter(makeDeps({
      jobService: stubJobService,
      previewDomain: 'preview.test',
    }));
    const req = fakePreviewReq({ cookie: 'preview_token=valid' });
    const res = fakeRes();
    await handler(req as any, res as any);

    expect(res.statusCode).toBe(502);
    fetchSpy.mockRestore();
  });
});


// ---------------------------------------------------------------------------
// CORS on the Bearer endpoints
//
// The web client calls GET /__preview/health cross-origin (app origin →
// workspace origin) with an Authorization header, which forces a preflight.
// This router answers ahead of Hono's cors() middleware, so it must speak
// CORS itself — otherwise the browser blocks every readiness probe and the
// preview's "Your app is starting…" overlay never clears.
// ---------------------------------------------------------------------------

describe('CORS on /__preview/* Bearer endpoints', () => {
  const APP_ORIGIN = 'https://app.example.com';

  async function withServer(
    deps: Parameters<typeof createPreviewInternalRouter>[0],
    fn: (base: string) => Promise<void>,
  ): Promise<void> {
    const handler = createPreviewInternalRouter(deps);
    const srv = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address() as net.AddressInfo;
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve, reject) =>
        srv.close((err) => (err ? reject(err) : resolve())),
      );
    }
  }

  function makeDeps(auth = okAuth) {
    return {
      auth,
      tracker: new ChannelStartTracker(),
      channelService: { get: () => null } as any,
      terminalManager: {
        getSessionsForAgent: () => [],
        createSession: () => '',
        write: () => {},
        close: () => {},
      },
      jobService: { listActive: () => [], listByChannel: () => [] } as any,
      projectService: { list: () => [] } as any,
      previewDomain: '',
    };
  }

  it('answers the health preflight without auth and allows the Authorization header', async () => {
    const authenticate = vi.fn(async () => ({ success: false }));
    await withServer(makeDeps({ networkRefusal: () => null, authenticate } as any), async (base) => {
      const res = await fetch(`${base}/__preview/health?port=4000`, {
        method: 'OPTIONS',
        headers: {
          Origin: APP_ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-methods')).toContain('GET');
      expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization');
    });
    // Preflights never carry credentials — they must not be gated on them.
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('lets the browser read the health probe result', async () => {
    await withServer(makeDeps(), async (base) => {
      const res = await fetch(`${base}/__preview/health?port=4000`, {
        headers: { Origin: APP_ORIGIN, Authorization: 'Bearer x' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });
  });

  it('lets the browser read a 401 instead of an opaque network failure', async () => {
    const deps = makeDeps({ networkRefusal: () => null, authenticate: async () => ({ success: false }) } as any);
    await withServer(deps, async (base) => {
      const res = await fetch(`${base}/__preview/health?port=4000`, {
        headers: { Origin: APP_ORIGIN, Authorization: 'Bearer bad' },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });
  });
});
