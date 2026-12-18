/**
 * PATCH /agents/:id/instances/:instanceId — a person names a terminal's tab.
 * The name is display only (the session label is untouched) and goes through
 * TerminalSessionManager.setTitle, which announces it to every client.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { IPty } from 'node-pty';
import { createInstanceRoutes } from './instances.js';
import { TerminalSessionManager } from '../../services/TerminalSessionManager.js';
import type { RouteDeps, Variables } from './deps.js';

const stubPty = () => ({
  onData: () => ({ dispose() {} }),
  onExit: () => ({ dispose() {} }),
  write() {}, resize() {}, kill() {}, pause() {}, resume() {},
  pid: 123, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
}) as unknown as IPty;

let terminalManager: TerminalSessionManager;
let terminalId: string;
let canInteract: boolean;

function app() {
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: {} },
    roleService: {
      resolveAgentPermissions: () => ({ view_agent: true, interact_agent: canInteract }),
      hasPermission: () => false,
      hasAgentPermission: () => canInteract,
    },
    terminalManager,
  } as unknown as RouteDeps;
  const a = new Hono<{ Variables: Variables }>();
  a.use('*', async (c, next) => { c.set('userId', 'u1'); c.set('isOwner', false); await next(); });
  a.route('', createInstanceRoutes(deps));
  return a;
}

const rename = (agentId: string, instanceId: string, body: unknown) =>
  app().request(`/agents/${agentId}/instances/${instanceId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  canInteract = true;
  terminalManager = new TerminalSessionManager({ ptySpawn: () => stubPty(), stateProbe: () => new Map(), stateProbeIntervalMs: 60_000 });
  terminalId = terminalManager.createSession('chan-1', { label: 'terminal_chat' });
});
afterEach(() => terminalManager.closeAll());

describe('PATCH /agents/:id/instances/:instanceId', () => {
  it('names the terminal and answers with the stored (normalized) name', async () => {
    const res = await rename('chan-1', terminalId, { title: '  reviewer  ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, title: 'reviewer' });
    expect(terminalManager.getSession(terminalId)?.title).toBe('reviewer');
    expect(terminalManager.getSession(terminalId)?.label).toBe('terminal_chat');
  });

  it('clears the name with null', async () => {
    terminalManager.setTitle(terminalId, 'reviewer');
    const res = await rename('chan-1', terminalId, { title: null });
    expect(await res.json()).toEqual({ success: true, title: null });
    expect(terminalManager.getSession(terminalId)?.title).toBeNull();
  });

  it('refuses a body without a string-or-null title', async () => {
    expect((await rename('chan-1', terminalId, {})).status).toBe(400);
    expect((await rename('chan-1', terminalId, { title: 7 })).status).toBe(400);
  });

  it("will not rename another channel's terminal through this channel's URL", async () => {
    const res = await rename('chan-2', terminalId, { title: 'x' });
    expect(res.status).toBe(404);
    expect(terminalManager.getSession(terminalId)?.title).toBeNull();
  });

  it('requires interact permission on the channel', async () => {
    canInteract = false;
    expect((await rename('chan-1', terminalId, { title: 'x' })).status).toBe(403);
  });
});
