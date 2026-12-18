// @vitest-environment jsdom
/**
 * A deploy-result notification is about a PROJECT: it carries no task, channel
 * or job, so clicking it opens that project's Deploy tab — where the run's log
 * tail, test report and shipped tickets already live. Without this branch it
 * would fall all the way through to the server home.
 */
import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import {
  configurePlatform,
  useConnectionStore,
  useJobStore,
  useProjectStore,
  useTabStore,
  DEFAULT_TOOL,
} from '@runhq/ui';
import { openNotificationTarget } from './openNotificationTarget';

beforeAll(() => {
  // openTab persists the project's tab layout through the platform storage
  // adapter, which is unconfigured in a bare unit test.
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: '', consoleUrl: '', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as any);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

beforeEach(() => {
  useConnectionStore.setState({ serverId: 's1' } as any);
  useTabStore.setState({ layouts: {} } as any);
  useProjectStore.getState().selectProject(null);
  useJobStore.getState().selectJob(null);
});

const deployNotification = (over: Record<string, unknown> = {}) => ({
  server_id: 's1',
  channel_id: null,
  job_id: null,
  project_id: 'p1',
  event_type: 'deploy_failed' as const,
  ...over,
});

describe('openNotificationTarget — deploy results', () => {
  it('selects the project and its Deploy tool on the same server', () => {
    const paths: string[] = [];
    const stripBefore = useTabStore.getState().getStripTabs('p1');
    openNotificationTarget(deployNotification(), (p) => paths.push(p));

    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
    // A deep link renders its selection whether or not the tool has a strip
    // tab, so clicking a notification must NOT rewrite the strip the user
    // arranged — same contract as useServerTabRouting's URL→store path.
    expect(useTabStore.getState().getStripTabs('p1')).toEqual(stripBefore);
    expect(paths).toEqual(['/server/s1/project/p1/deploy']);
  });

  it('routes a success the same way as a failure', () => {
    const paths: string[] = [];
    openNotificationTarget(deployNotification({ event_type: 'deploy_succeeded' }), (p) => paths.push(p));
    expect(paths).toEqual(['/server/s1/project/p1/deploy']);
  });

  it('clears a stale job selection so the Deploy tab is what renders', () => {
    useJobStore.getState().selectJob('j9');
    openNotificationTarget(deployNotification(), () => {});
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });

  it('on another server only navigates — that shell opens the tab from the URL', () => {
    const paths: string[] = [];
    openNotificationTarget(deployNotification({ server_id: 's2', project_id: 'p7' }), (p) => paths.push(p));

    // No local store was touched: p7 belongs to a server we are not connected to.
    expect(useProjectStore.getState().selectedProjectId).toBeNull();
    expect(useTabStore.getState().getLayout('p7').selection).toEqual({ kind: 'tab', tab: DEFAULT_TOOL });
    expect(paths).toEqual(['/server/s2/project/p7/deploy']);
  });

  it('falls back to the server home when the deploy has no project', () => {
    // workspaceProjectId is nullable on the mirror row, so project_id can be ''.
    const paths: string[] = [];
    openNotificationTarget(deployNotification({ project_id: '' }), (p) => paths.push(p));
    expect(paths).toEqual(['/server/s1']);
  });
});
