import { describe, it, expect } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { DeployService } from './DeployService.js';

/**
 * `linkTicket` remembers the ticket a failure-panel button filed ON THE RUN, so
 * every later visit (reload, another device) opens that ticket instead of
 * offering to file a duplicate.
 */
describe('DeployService.linkTicket', () => {
  const FAILED: DeployRecord = {
    id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main',
    command: 'deploy', startedAt: 1, finishedAt: 2, outcome: 'failure', exitCode: 1,
  };

  function makeService(todoIds: string[] = ['t1', 't2'], todoProject: Record<string, string> = { other: 'p2' }) {
    // Same read-merge-write contract as ProjectService's JSON-column history.
    let history: DeployRecord[] = [{ ...FAILED }];
    const emitted: Array<{ projectId: string; record: DeployRecord }> = [];
    const deps: any = {
      serverId: 's1',
      projectService: {
        get: (id: string) => ({ id, queuedDeploys: [] }),
        getDeployHistory: () => history.map((r) => ({ ...r })),
        updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
          const idx = history.findIndex((r) => r.id === id);
          if (idx === -1) return null;
          history = history.map((r, i) => (i === idx ? { ...r, ...patch, id } : r));
          return { ...history[idx] };
        },
      },
      eventBus: { emit: (_e: string, payload: { projectId: string; record: DeployRecord }) => emitted.push(payload) },
      taskReadService: {
        get: async (id: string) =>
          todoIds.includes(id) || todoProject[id] ? { id, projectId: todoProject[id] ?? 'p1' } : null,
      },
    };
    return { service: new DeployService(deps), emitted, history: () => history };
  }

  it('persists the ticket on the run and broadcasts the updated record', async () => {
    const { service, emitted, history } = makeService();
    const rec = await service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'deploy', todoId: 't1' });

    expect(rec.filedTickets).toEqual({ deploy: 't1' });
    expect(history()[0].filedTickets).toEqual({ deploy: 't1' });
    expect(emitted).toEqual([{ projectId: 'p1', record: rec }]);
  });

  it("keeps the run's other buttons' tickets", async () => {
    const { service } = makeService();
    await service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'fix', todoId: 't1' });
    const rec = await service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'improve', todoId: 't2' });
    expect(rec.filedTickets).toEqual({ fix: 't1', improve: 't2' });
  });

  it('refuses an unknown run, ticket, or kind', async () => {
    const { service, emitted } = makeService();
    await expect(service.linkTicket({ projectId: 'p1', recordId: 'nope', kind: 'deploy', todoId: 't1' }))
      .rejects.toMatchObject({ status: 404 });
    await expect(service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'deploy', todoId: 'missing' }))
      .rejects.toMatchObject({ status: 404 });
    await expect(service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'bogus' as any, todoId: 't1' }))
      .rejects.toMatchObject({ status: 400 });
    expect(emitted).toEqual([]);
  });

  it("refuses another project's ticket", async () => {
    const { service } = makeService();
    await expect(service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'deploy', todoId: 'other' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('forgets a deleted ticket on the run that linked it, and only that link', async () => {
    const { service, emitted, history } = makeService();
    await service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'fix', todoId: 't1' });
    await service.linkTicket({ projectId: 'p1', recordId: 'd1', kind: 'improve', todoId: 't2' });
    emitted.length = 0;

    service.forgetTicket({ id: 't1', projectId: 'p1' });
    expect(history()[0].filedTickets).toEqual({ improve: 't2' });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].record.filedTickets).toEqual({ improve: 't2' });

    // A ticket no run links is a no-op — no write, no broadcast.
    service.forgetTicket({ id: 'unrelated', projectId: 'p1' });
    expect(emitted).toHaveLength(1);
  });
});
