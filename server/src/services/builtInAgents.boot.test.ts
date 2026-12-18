/**
 * The real boot, on a workspace from before agents were built in: no job agent
 * on record, and agents of its own. Next boot it has both built-ins, and a job
 * created with no agent runs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startServer, type RunHQServer } from '../server.js';
import { createTestEdition } from '../edition/testing/testEdition.js';
import { closeDb, getDb, initDb } from '../db/index.js';
import { AgentEntityService } from './AgentEntityService.js';
import { ServerSettingsService } from './ServerSettingsService.js';
import { WorkflowService } from '../workflow/service.js';

describe('boot of an existing workspace', () => {
  let server: RunHQServer | null = null;
  let baseDir: string;
  let prevBaseDir: string | undefined;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'built-in-boot-'));
    prevBaseDir = process.env.PROJECT_BASE_DIR;
    process.env.PROJECT_BASE_DIR = baseDir;
  });
  afterEach(async () => {
    if (server) { await server.close(); server = null; }
    if (prevBaseDir === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseDir;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('adopts its coder, adds the support agent, and keeps its own agents', async () => {
    const databasePath = path.join(baseDir, 'server.db');
    initDb({ path: databasePath });
    const before = new AgentEntityService(getDb(), new WorkflowService(getDb()));
    const custom = before.create({ serverId: 'ws_old', name: 'Reviewer', template: 'general', sortOrder: 0 });
    const coder = before.create({ serverId: 'ws_old', name: 'Jev', template: 'claude-code', sortOrder: 1 });
    closeDb();

    server = await startServer({ serverId: 'ws_old', port: 3197, databasePath }, createTestEdition());

    const agents = new AgentEntityService(server.db, new WorkflowService(server.db)).list('ws_old');
    expect(agents.map((a) => [a.name, a.starterTemplate])).toEqual([
      [custom.name, 'general'],
      [coder.name, 'claude-code'],
      ['Support', 'support'],
    ]);
    expect(new ServerSettingsService(server.db).getDefaultJobAgentId('ws_old')).toBe(coder.id);
  });
});
