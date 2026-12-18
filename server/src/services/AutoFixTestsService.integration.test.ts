/**
 * Fix failed tests over the real project store (SQLite): the setting and the
 * loop's state survive as columns on the project, so a restart neither forgets
 * how many fix jobs it started nor starts a second one for a run it handled.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';
import { AutoFixTestsService, type AutoFixTestsDeps } from './AutoFixTestsService.js';

const MEMBER = { userId: 'u-jordan', userName: 'Jordan' };

describe('AutoFixTestsService over the real project store', () => {
  let projects: ProjectService;
  beforeEach(() => {
    initDb({ path: ':memory:' });
    projects = new ProjectService(getDb());
  });
  afterEach(() => { closeDb(); });

  function makeService(started: string[]) {
    const bus = new EventEmitter();
    const service = new AutoFixTestsService({
      projectService: projects,
      eventBus: bus as unknown as AutoFixTestsDeps['eventBus'],
      mayAct: () => true,
      isJobInProgress: () => true,
      startFix: async ({ title }) => { started.push(title); return { todoId: `t${started.length}`, jobId: `j${started.length}` }; },
      linkTicket: async () => undefined,
    });
    return service;
  }

  it('a project with no setting reads as off, with three tries', () => {
    const p = projects.create({ name: 'App', serverId: 's1' });
    expect(projects.get(p.id)?.autoFixTests).toEqual({ enabled: false, environmentId: null, maxAttempts: 3, armedBy: null });
    expect(projects.get(p.id)?.autoFixTestsState).toBeNull();
  });

  it('keeps the count across a restart', async () => {
    const p = projects.create({ name: 'App', serverId: 's1' });
    projects.update(p.id, { deployConfig: { environments: [{ id: 'env-prod', name: 'production', branch: 'main', command: 'deploy', testCommand: 'pnpm test', onDeploySuccess: 'none' }] } });
    projects.setGithubLink(p.id, { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' });
    projects.setAutoFixTests(p.id, { enabled: true, environmentId: 'env-prod', maxAttempts: 3, armedBy: MEMBER });
    expect(projects.get(p.id)?.autoFixTests?.armedBy).toEqual(MEMBER);

    const failed = { id: 'r1', projectId: p.id, environmentId: 'env-prod', environmentName: 'production', branch: 'main', command: 'deploy', startedAt: 1, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: 'a' } as DeployRecord;
    const started: string[] = [];
    await makeService(started).onDeployUpdate(p.id, failed);
    expect(started).toHaveLength(1);
    expect(projects.get(p.id)?.autoFixTestsState).toMatchObject({ attempts: 1, lastRecordId: 'r1', lastJobId: 'j1' });

    // A restart: the same run reported again starts nothing.
    await makeService(started).onDeployUpdate(p.id, failed);
    expect(started).toHaveLength(1);
  });
});
