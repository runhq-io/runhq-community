/**
 * Server Module Tests
 *
 * Tests for the startServer() function and server lifecycle.
 */

import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest';
import * as http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, type RunHQServer } from './server.js';
import { createTestEdition } from './edition/testing/testEdition.js';
import { jobs } from './db/schema.js';
import { deriveSharedKey, verifySignature } from './workflow/security/hmac.js';
import { signPreviewSessionToken } from './services/preview/previewSessionToken.js';
import { canonicalWidgetConfigPayload } from './http/preview-proxy.js';

describe('startServer', () => {
  let server: RunHQServer | null = null;
  let previewApp: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    if (previewApp) {
      await new Promise<void>((resolve, reject) => {
        previewApp!.close((err) => (err ? reject(err) : resolve()));
      });
      previewApp = null;
    }
    vi.restoreAllMocks();
  });

  it('should start server with minimal config', async () => {
    server = await startServer({
      serverId: 'ws_test',
      port: 3100,
      databasePath: ':memory:',
    }, createTestEdition());

    expect(server).toBeDefined();
    expect(server.httpServer).toBeDefined();
    expect(server.wsServer).toBeDefined();
    expect(server.db).toBeDefined();
    expect(server.config.serverId).toBe('ws_test');
    expect(server.config.port).toBe(3100);
  });

  // A timer close() leaves running fires on the DB it closed: in a vitest
  // worker that was "The database connection is not open", thrown in whatever
  // test file ran next (the job activity monitor's 3 s check, after
  // turnOn.integration.test.ts).
  it('close() stops every periodic timer startServer() started', async () => {
    const live = new Set<ReturnType<typeof setInterval>>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const timer = realSetInterval(...args);
      live.add(timer);
      return timer;
    }) as typeof setInterval);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(((timer?: ReturnType<typeof setInterval>) => {
      if (timer) live.delete(timer);
      realClearInterval(timer);
    }) as typeof clearInterval);
    const dir = mkdtempSync(join(tmpdir(), 'server-close-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const started = await startServer({ serverId: 'ws_close', port: 3111, dataDir: dir, databasePath: join(dir, 'runhq.db') }, createTestEdition());
    expect(live.size).toBeGreaterThan(0);
    await started.close();

    expect(live.size).toBe(0);
  }, 30_000);

  it('should apply default values', async () => {
    server = await startServer({
      serverId: 'proj_defaults',
      port: 3101,
      databasePath: ':memory:',
    }, createTestEdition());

    expect(server.config.host).toBe('localhost');
    expect(server.config.authMode).toBe('none');
    expect(server.config.version).toBe('0.1.0');
  });

  it('should accept custom config values', async () => {
    // A real data dir, created for this test: a booted server writes its
    // runtime state there (CLI helpers, a credential token, restart history),
    // so a path relative to the working directory lands that state wherever
    // the suite happens to be run from — inside the repository included.
    const dataDir = mkdtempSync(join(tmpdir(), 'runhq-server-test-'));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    server = await startServer({
      serverId: 'ws_custom',
      port: 3102,
      host: '127.0.0.1',
      serverName: 'Custom Server',
      authMode: 'token',
      staticToken: 'test_token',
      apiUrl: 'http://localhost:3000',
      databasePath: ':memory:',
      dataDir,
      version: '1.0.0',
    }, createTestEdition());

    expect(server.config.host).toBe('127.0.0.1');
    expect(server.config.serverId).toBe('ws_custom');
    expect(server.config.serverName).toBe('Custom Server');
    expect(server.config.authMode).toBe('token');
    expect(server.config.staticToken).toBe('test_token');
    expect(server.config.apiUrl).toBe('http://localhost:3000');
    expect(server.config.dataDir).toBe(dataDir);
    expect(server.config.version).toBe('1.0.0');
  });

  it('should respond to health check', async () => {
    server = await startServer({
      serverId: 'proj_health',
      port: 3103,
      databasePath: ':memory:',
    }, createTestEdition());

    const res = await fetch('http://localhost:3103/health');
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.status).toBe('ok');
  });

  it('should respond to info endpoint', async () => {
    server = await startServer({
      serverId: 'ws_info_test',
      port: 3104,
      databasePath: ':memory:',
    }, createTestEdition());

    const res = await fetch('http://localhost:3104/info');
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.serverId).toBe('ws_info_test');
  });

  it('should close gracefully', async () => {
    server = await startServer({
      serverId: 'proj_close',
      port: 3105,
      databasePath: ':memory:',
    }, createTestEdition());

    // Server should be responding
    const res1 = await fetch('http://localhost:3105/health');
    expect(res1.status).toBe(200);

    // Close server
    await server.close();
    server = null;

    // Server should not be responding
    await expect(fetch('http://localhost:3105/health')).rejects.toThrow();
  });

  it('should handle multiple start/stop cycles', async () => {
    // First cycle
    server = await startServer({
      serverId: 'proj_cycle1',
      port: 3106,
      databasePath: ':memory:',
    }, createTestEdition());
    let res = await fetch('http://localhost:3106/health');
    expect(res.status).toBe(200);
    await server.close();
    server = null;

    // Second cycle on same port
    server = await startServer({
      serverId: 'proj_cycle2',
      port: 3106,
      databasePath: ':memory:',
    }, createTestEdition());
    res = await fetch('http://localhost:3106/health');
    expect(res.status).toBe(200);
  });

  it('should create agents via API', async () => {
    server = await startServer({
      serverId: 'proj_agents',
      port: 3107,
      databasePath: ':memory:',
    }, createTestEdition());

    // Create an agent
    const createRes = await fetch('http://localhost:3107/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Agent',
        serverId: 'proj_agents',
      }),
    });

    expect(createRes.status).toBe(201);
    const { data: agent } = await createRes.json();
    expect(agent.name).toBe('Test Agent');
    expect(agent.id).toBeDefined();

    // List agents
    const listRes = await fetch('http://localhost:3107/api/agents');
    expect(listRes.status).toBe(200);
    const { data: agents } = await listRes.json();
    expect(agents).toHaveLength(1);
    expect(agents[0].id).toBe(agent.id);
  });

  it('asks the cloud API for widget config with a workspace signature, never the viewer credential', async () => {
    // A preview-scoped cookie is what every live preview session now carries.
    // It must NOT be forwarded (the cloud API cannot verify it, and it is the
    // viewer's credential) — the workspace authenticates the config lookup
    // itself, with an HMAC over its SERVER_TOKEN-derived shared key.
    const serverToken = 'ws-widget-gap-secret';
    server = await startServer({
      serverId: 'ws_widget_gap',
      port: 3108,
      databasePath: ':memory:',
      // An authenticating mode: under AUTH_MODE=none the server answers only
      // requests addressed to localhost (auth/localOnlyGuard.ts), and a
      // preview host is not one.
      authMode: 'token',
      staticToken: 'ws-widget-gap-static',
      previewDomain: 'preview.test',
      cloudApiUrl: 'https://api.example.com',
      serverToken,
    }, createTestEdition());

    // Widget config is intentionally resolved only after the proxy sees an
    // HTML response. Use a real upstream so this exercises that production
    // path instead of stopping at the proxy's unavailable-preview response.
    previewApp = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head></head><body>Preview</body></html>');
    });
    await new Promise<void>((resolve, reject) => {
      previewApp!.once('error', reject);
      previewApp!.listen(0, '127.0.0.1', () => {
        previewApp!.off('error', reject);
        resolve();
      });
    });
    const previewPort = (previewApp.address() as { port: number }).port;
    const machineId = process.env.FLY_MACHINE_ID || 'mid';

    // A real job claiming the upstream port, so resolveProjectIdForPortWithService
    // resolves a real workspaceProjectId — otherwise fetchPreviewWidgetConfig's
    // OWN unrelated fail-closed guard (no projectId) would mask whether this
    // test's guard is the one doing the work.
    const now = Date.now();
    server.db.insert(jobs).values({
      id: 'job_widget_gap',
      serverId: 'ws_widget_gap',
      projectId: 'proj_widget_gap',
      previewPort,
      createdAt: now,
      updatedAt: now,
    } as any).run();

    const previewToken = signPreviewSessionToken(deriveSharedKey(serverToken), {
      userId: 'u1',
      userName: 'Ada',
      isOwner: true,
      expMs: Date.now() + 600_000,
    });

    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (url: any, init?: any) => {
        if (String(url).includes('/preview/widget-config')) {
          return new Response(JSON.stringify({ shouldInject: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return realFetch(url, init);
      },
    );
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: 'localhost',
          port: 3108,
          path: '/',
          headers: {
            host: `${previewPort}-${machineId}.preview.test`,
            cookie: `preview_token=${previewToken}`,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
      req.end();
    });

    const widgetConfigCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes('/preview/widget-config'),
    );
    expect(widgetConfigCalls).toHaveLength(1);

    const init = widgetConfigCalls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    // The viewer's cookie stays on this machine.
    expect(headers.Authorization).toBeUndefined();
    expect(JSON.stringify(init.headers)).not.toContain(previewToken);
    // The signature is the workspace's own, over the resolved project.
    expect(
      verifySignature(
        deriveSharedKey(serverToken),
        headers['x-runhq-timestamp'],
        canonicalWidgetConfigPayload('ws_widget_gap', 'proj_widget_gap'),
        headers['x-runhq-signature'],
      ),
    ).toBe(true);
  });
});
