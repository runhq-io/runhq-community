/**
 * GET /agents/:id/instances → `coderTerminal`: which terminal of the job's
 * pane its coder runs in. The pane's Formatted | Terminal switch hangs on it.
 *
 * The bug this covers: the lookup asked for the channel's job with the
 * default archive filter, so an ARCHIVED job's pane was told it had no coder
 * terminal. Unarchive (and Resume) never re-reads it, so the switch stayed
 * missing until a reload. The coder terminal is a fact of the job's workflow,
 * not of whether the job is archived.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { initDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createInstanceRoutes } from './instances.js';
import { getTemplate } from '../../workflow/templates.js';
import type { RouteDeps, Variables } from './deps.js';

let jobService: JobService;
let jobId: string;

function appFor() {
  const definition = getTemplate('claude-code').graph;
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: { CLAUDE_CODE_TAB: false } },
    roleService: {
      resolveAgentPermissions: () => ({ view_agent: true }),
      hasPermission: () => false,
      hasAgentPermission: () => true,
    },
    jobService,
    terminalManager: { getSessionsForAgent: () => [] },
    workflowSubsystem: { workflowSvc: { getJobWorkflow: (id: string) => (id === jobId ? { definition } : null) } },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => { c.set('userId', 'u1'); c.set('isOwner', false); await next(); });
  app.route('', createInstanceRoutes(deps));
  return app;
}

const coderTerminalOfPane = async () => {
  const res = await appFor().request('/agents/chan-1/instances');
  expect(res.status).toBe(200);
  return (await res.json()).coderTerminal;
};

beforeEach(() => {
  jobService = new JobService(initDb({ path: ':memory:' }));
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'debug and resolve' }, 'ws_t');
  jobService.setChannelId(job.id, 'chan-1');
  jobId = job.id;
});

describe('GET /agents/:id/instances → coderTerminal', () => {
  it('names the coder terminal of a live job', async () => {
    expect(await coderTerminalOfPane()).toEqual({ label: 'terminal_1', kind: 'claude' });
  });

  it('names it for an archived job too — unarchiving must not need a reload to get the switch back', async () => {
    expect(jobService.archiveByUser(jobId, 'u1')).toBe(true);
    expect(await coderTerminalOfPane()).toEqual({ label: 'terminal_1', kind: 'claude' });
  });

  it('is null for a channel with no job', async () => {
    jobService.setChannelId(jobId, 'chan-other');
    expect(await coderTerminalOfPane()).toBeNull();
  });
});
