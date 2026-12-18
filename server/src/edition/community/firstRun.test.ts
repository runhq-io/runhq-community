/**
 * A Community install's first start: its data dir does not exist yet. The
 * server makes it (readable by this user alone) before anything keeps a
 * secret there, wherever the database lives.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { startServer, type RunHQServer } from '../../server.js';
import { OWNER_TOKEN_FILE } from './accounts/ownerToken.js';
import { createCommunityEdition } from './index.js';

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('Community’s first start', () => {
  let server: RunHQServer;
  let root: string;
  let dataDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['CLOUD_API_URL', 'SERVER_TOKEN', 'PROJECT_BASE_DIR']) savedEnv[key] = process.env[key];
    delete process.env.CLOUD_API_URL;
    delete process.env.SERVER_TOKEN;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'community-first-run-'));
    dataDir = path.join(root, 'state', 'runhq');
    process.env.PROJECT_BASE_DIR = path.join(root, 'projects');
    const webDist = path.join(root, 'web');
    fs.mkdirSync(webDist, { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><head></head><body></body></html>');

    server = await startServer(
      {
        serverId: 'ws_community_first_run',
        port: await freePort(),
        host: '127.0.0.1',
        authMode: 'local',
        local: { publicHostname: null, trustProxyTls: false, tls: null, webDist },
        dataDir,
        // Elsewhere, so nothing but the server itself makes the data dir.
        databasePath: path.join(root, 'db', 'runhq.db'),
      },
      createCommunityEdition({}),
    );
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('makes the data dir, for this user alone, and keeps the owner token there', () => {
    expect(fs.statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dataDir, OWNER_TOKEN_FILE)).mode & 0o777).toBe(0o600);
  });
});
