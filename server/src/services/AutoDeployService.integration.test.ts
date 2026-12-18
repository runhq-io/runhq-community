/**
 * Deploy after merging over the real project store (SQLite): the setting and
 * the scheduled deploy survive as columns on the project, and a fresh service
 * — a restart — picks the scheduled deploy back up and runs it.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';
import { AutoDeployService, type AutoDeployDeps } from './AutoDeployService.js';

const HOUR = 60 * 60 * 1000;

describe('AutoDeployService over the real project store', () => {
  let projects: ProjectService;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 9, 30, 14, 0, 0));
    initDb({ path: ':memory:' });
    projects = new ProjectService(getDb());
  });
  afterEach(() => { closeDb(); vi.useRealTimers(); });

  function makeService(triggered: string[]) {
    const bus = new EventEmitter();
    const deps: AutoDeployDeps = {
      serverId: 's1',
      projectService: projects,
      deployService: {
        isRunning: () => false,
        trigger: async (opts) => {
          triggered.push(`${opts.environmentId}:${opts.automatic.landings}`);
          return { id: 'run', projectId: opts.projectId, environmentId: opts.environmentId, environmentName: 'production', branch: 'main', command: 'x', startedAt: Date.now(), outcome: 'running', automatic: opts.automatic } as DeployRecord;
        },
      },
      eventBus: bus as unknown as AutoDeployDeps['eventBus'],
    };
    const service = new AutoDeployService(deps);
    service.start();
    return { service, bus };
  }

  it('a project with no setting reads as off, with the one-hour default', () => {
    const p = projects.create({ name: 'App', serverId: 's1' });
    expect(projects.get(p.id)?.autoDeploy).toEqual({ enabled: false, environmentId: null, delayMs: HOUR });
    expect(projects.get(p.id)?.scheduledDeploy).toBeNull();
  });

  it('stores the scheduled deploy, and a restarted service runs it when it comes due', async () => {
    const p = projects.create({ name: 'App', serverId: 's1' });
    projects.update(p.id, { deployConfig: { environments: [{ id: 'env-prod', name: 'production', branch: 'main', command: 'deploy', onDeploySuccess: 'none' }] } });
    projects.setGithubLink(p.id, { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' });
    projects.setAutoDeploy(p.id, { enabled: true, environmentId: 'env-prod', delayMs: HOUR });

    const before: string[] = [];
    const first = makeService(before);
    first.bus.emit('base-branch:synced', { projectId: p.id, trigger: 'pr_merged', branch: 'ticket-a', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    first.bus.emit('base-branch:synced', { projectId: p.id, trigger: 'pr_merged', branch: 'ticket-b', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });

    const stored = projects.get(p.id)?.scheduledDeploy;
    expect(stored).toMatchObject({ environmentId: 'env-prod', landings: 2, branches: ['ticket-a', 'ticket-b'], dueAt: Date.now() + HOUR });

    // The process goes away before the deploy is due.
    first.service.stop();
    const after: string[] = [];
    makeService(after);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(before).toEqual([]);
    expect(after).toEqual(['env-prod:2']);
    expect(projects.get(p.id)?.scheduledDeploy).toBeNull();
  });
});
