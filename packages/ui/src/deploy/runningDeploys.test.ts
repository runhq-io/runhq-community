import { beforeEach, describe, expect, it } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { runningDeploysStatus, useRunningDeploysStore } from './runningDeploys';

function rec(over: Partial<DeployRecord> & Pick<DeployRecord, 'id'>): DeployRecord {
  return {
    projectId: 'p1',
    environmentId: 'prod',
    environmentName: 'production',
    branch: 'master',
    command: 'deploy',
    startedAt: 1,
    outcome: 'running',
    ...over,
  } as DeployRecord;
}

const store = () => useRunningDeploysStore.getState();
const running = (projectId = 'p1') => store().byProject.get(projectId)?.map((r) => r.id) ?? [];

describe('running deploys', () => {
  beforeEach(() => useRunningDeploysStore.setState({ byProject: new Map(), finished: new Set() }));

  it('takes the running records of a history read, and only those', () => {
    store().reconcile('p1', [rec({ id: 'a' }), rec({ id: 'b', outcome: 'success' })]);
    expect(running()).toEqual(['a']);
    store().reconcile('p1', [rec({ id: 'a', outcome: 'success' })]);
    expect(store().byProject.has('p1')).toBe(false);
  });

  it('follows live updates from start to finish', () => {
    store().apply(rec({ id: 'a', phase: 'testing' }));
    expect(running()).toEqual(['a']);
    store().apply(rec({ id: 'a', phase: 'deploying' }));
    expect(store().byProject.get('p1')?.[0].phase).toBe('deploying');
    store().apply(rec({ id: 'a', outcome: 'success' }));
    expect(running()).toEqual([]);
  });

  // The read was sent before the run finished and answered after: it must
  // not bring the spinner back for a run already seen ending.
  it('a stale history read cannot revive a run seen finishing live', () => {
    store().apply(rec({ id: 'a' }));
    store().apply(rec({ id: 'a', outcome: 'failure' }));
    store().reconcile('p1', [rec({ id: 'a' })]);
    expect(running()).toEqual([]);
  });

  it('keeps projects apart', () => {
    store().apply(rec({ id: 'a' }));
    store().apply(rec({ id: 'b', projectId: 'p2' }));
    store().reconcile('p1', []);
    expect(running('p1')).toEqual([]);
    expect(running('p2')).toEqual(['b']);
  });

  it('keeps identity when a read says nothing new', () => {
    store().reconcile('p1', [rec({ id: 'a' })]);
    const before = store().byProject;
    store().reconcile('p1', [rec({ id: 'a' })]);
    expect(store().byProject).toBe(before);
  });

  it('names the run by phase and environment, or counts several', () => {
    const title = (list: DeployRecord[]) => runningDeploysStatus(list)?.title ?? null;
    expect(runningDeploysStatus([])).toBeNull();
    expect(title([rec({ id: 'a', phase: 'testing' })])).toBe('Running tests · production');
    expect(title([rec({ id: 'a', phase: 'deploying' })])).toBe('Deploying · production');
    expect(title([rec({ id: 'a' }), rec({ id: 'b' })])).toBe('2 deploys running');
  });

  it('says when a run is waiting for input, alone or among several', () => {
    const waiting = { since: 1, prompt: 'Ok to proceed? (Y/n)', process: 'node' };
    expect(runningDeploysStatus([rec({ id: 'a', phase: 'deploying', waitingForInput: waiting })])).toEqual({ title: 'Waiting for input · production', waitingForInput: true });
    expect(runningDeploysStatus([rec({ id: 'a', waitingForInput: waiting }), rec({ id: 'b' })])).toEqual({ title: '2 deploys running · 1 waiting for input', waitingForInput: true });
    expect(runningDeploysStatus([rec({ id: 'a', phase: 'deploying' })])?.waitingForInput).toBe(false);
  });

  it('a history read that finds a run waiting for input updates it', () => {
    store().reconcile('p1', [rec({ id: 'a' })]);
    store().reconcile('p1', [rec({ id: 'a', waitingForInput: { since: 1, prompt: null, process: 'bash' } })]);
    expect(store().byProject.get('p1')?.[0].waitingForInput).toBeTruthy();
  });
});
