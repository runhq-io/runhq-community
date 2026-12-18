// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { DeployAutomationSection } from './DeployAutomationSection';
import type { Project } from '@runhq/server-protocol';
import { useProjectStore } from '@runhq/ui';

function stubServer() {
  (window as any).server = { connection: {
    serverUrl: 'http://test-server',
    getToken: () => 'test-token',
    // useProjectRepo requires buildUrl/getHeaders (fetches repo status → folder
    // origin, which drives the folder-detect fast path). Without them it no-ops
    // and githubOrigin is never resolved.
    buildUrl: (path: string) => `http://test-server${path}`,
    getHeaders: () => ({ Authorization: 'Bearer test-token' }),
  } };
}
function mockFetch(map: Record<string, { status: number; body: any }>) {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
    const key = Object.keys(map).find((k) => url.includes(k)) ?? '';
    const r = map[key] ?? { status: 200, body: { success: true, data: [] } };
    return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.body), text: () => Promise.resolve('') } as Response);
  }));
}

async function flush() {
  await act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); });
}

const HOUR = 60 * 60 * 1000;
const PROD = { id: 'env-prod', name: 'production', branch: 'main', command: 'pnpm deploy', onDeploySuccess: 'none' as const };
const STAGING = { id: 'env-stg', name: 'staging', branch: 'staging', command: 'pnpm deploy:stg', onDeploySuccess: 'none' as const };
const LINK = { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' };

const PROJECT: Project = {
  id: 'p1', serverId: 'ws1', name: 'App', sortOrder: 0, createdAt: 0, updatedAt: 0,
  baseBranch: 'main',
  github: LINK as Project['github'],
  deployConfig: { environments: [STAGING, PROD] },
  autoDeploy: { enabled: false, environmentId: null, delayMs: HOUR },
  scheduledDeploy: null,
};

describe('DeployAutomationSection', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(() => { stubServer(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  describe('Deploy after merging', () => {
    const linked = () => mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: LINK } } });
    const sw = () => container.querySelector('[role="switch"][aria-label="Deploy after merging"]') as HTMLButtonElement;

    function stubDeploy(result: (change: unknown) => Project) {
      const calls: unknown[] = [];
      const cancels: string[] = [];
      (window as any).server.deploy = {
        setAuto: vi.fn(async (_id: string, change: unknown) => { calls.push(change); return result(change); }),
        cancelScheduled: vi.fn(async (id: string) => { cancels.push(id); return { ...PROJECT, scheduledDeploy: null }; }),
      };
      return { calls, cancels };
    }

    it('turning it on picks the environment that deploys the branch work merges into', async () => {
      linked();
      const { calls } = stubDeploy(() => ({ ...PROJECT, autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: HOUR } }));
      await act(async () => { root.render(<DeployAutomationSection project={PROJECT} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(container.textContent).toContain('Deploys when work merges into main.');
      await act(async () => { sw().click(); });
      await flush();
      expect(calls).toEqual([{ enabled: true, environmentId: PROD.id }]);
      expect(useProjectStore.getState().projects.get('p1')?.autoDeploy?.enabled).toBe(true);
    });

    it('while on, shows the environment and the wait, and changing the unit saves the new wait', async () => {
      linked();
      const on: Project = { ...PROJECT, autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: HOUR } };
      const { calls } = stubDeploy(() => on);
      await act(async () => { root.render(<DeployAutomationSection project={on} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const env = container.querySelector('#auto-deploy-env') as HTMLSelectElement;
      expect(env.value).toBe(PROD.id);
      expect((container.querySelector('#auto-deploy-wait') as HTMLInputElement).value).toBe('1');
      expect(container.textContent).toContain('each new merge restarts the wait');

      const unit = container.querySelector('select[aria-label="Wait unit"]') as HTMLSelectElement;
      await act(async () => {
        unit.value = 'minutes';
        unit.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(calls).toEqual([{ delayMs: 60 * 1000 }]);
    });

    it('says when the chosen environment deploys a branch nothing merges into', async () => {
      linked();
      stubDeploy(() => PROJECT);
      const mismatched: Project = { ...PROJECT, autoDeploy: { enabled: true, environmentId: STAGING.id, delayMs: HOUR } };
      await act(async () => { root.render(<DeployAutomationSection project={mismatched} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(container.textContent).toContain('staging deploys staging, but work merges into main — merges won’t start it.');
    });

    it('shows the scheduled deploy and cancels it', async () => {
      linked();
      const { cancels } = stubDeploy(() => PROJECT);
      const scheduled: Project = {
        ...PROJECT,
        autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: HOUR },
        scheduledDeploy: { environmentId: PROD.id, dueAt: Date.now() + 42 * 60 * 1000, firstLandedAt: 0, lastLandedAt: 0, landings: 2, branches: ['a', 'b'] },
      };
      await act(async () => { root.render(<DeployAutomationSection project={scheduled} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const note = container.querySelector('[data-testid="scheduled-deploy"]')!;
      expect(note.textContent).toContain('Deploys production at');
      expect(note.textContent).toContain('(in 42m)');
      expect(note.textContent).toContain('2 merges waiting');
      const cancel = [...note.querySelectorAll('button')].find((b) => b.textContent?.includes('Cancel'))!;
      await act(async () => { cancel.click(); });
      await flush();
      expect(cancels).toEqual(['p1']);
    });

    it('says a merged test fix redeploys its environment, with no countdown', async () => {
      linked();
      stubDeploy(() => PROJECT);
      const fix: Project = {
        ...PROJECT,
        autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: HOUR },
        scheduledDeploy: { environmentId: PROD.id, dueAt: Date.now(), firstLandedAt: 0, lastLandedAt: 0, landings: 1, branches: ['fix'], waitingForRun: true, testFix: true },
      };
      await act(async () => { root.render(<DeployAutomationSection project={fix} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const note = container.querySelector('[data-testid="scheduled-deploy"]')!;
      expect(note.textContent).toContain('Redeploys production after the fix when the deploy running now ends');
      expect(note.textContent).not.toContain('(in ');
    });

    it('is unavailable until there is an environment to deploy', async () => {
      linked();
      stubDeploy(() => PROJECT);
      const none: Project = { ...PROJECT, deployConfig: { environments: [] } };
      await act(async () => { root.render(<DeployAutomationSection project={none} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(sw().disabled).toBe(true);
      expect(container.textContent).toContain('Set up a deploy environment first.');
    });

    it('points at the environment that would not start: it deploys another branch', async () => {
      linked();
      stubDeploy(() => PROJECT);
      const opened: string[] = [];
      const mismatched: Project = { ...PROJECT, autoDeploy: { enabled: true, environmentId: STAGING.id, delayMs: HOUR } };
      await act(async () => {
        root.render(<DeployAutomationSection project={mismatched} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={(id) => opened.push(id)} />);
      });
      await flush();
      const open = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Open staging')!;
      await act(async () => { open.click(); });
      expect(opened).toEqual([STAGING.id]);
    });
  });

  describe('Fix failed deploys', () => {
    const TESTED = { ...PROD, testCommand: 'pnpm test' };
    const WITH_TESTS: Project = { ...PROJECT, deployConfig: { environments: [STAGING, TESTED] } };
    const KAI = { userId: 'u-kai', userName: 'Ada' };
    const sw = () => container.querySelector('[role="switch"][aria-label="Fix failed deploys"]') as HTMLButtonElement;
    const linked = (over: Record<string, unknown> = {}) =>
      mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: { ...LINK, ...over } } } });

    function stubDeploy(result: (change: unknown) => Project) {
      const calls: unknown[] = [];
      const resets: string[] = [];
      (window as any).server.deploy = {
        setAutoFix: vi.fn(async (_id: string, change: unknown) => { calls.push(change); return result(change); }),
        resetAutoFix: vi.fn(async (id: string) => { resets.push(id); return { ...WITH_TESTS, autoFixTestsState: null }; }),
      };
      return { calls, resets };
    }

    it('turning it on picks the environment deploying the branch fixes merge into', async () => {
      linked();
      const { calls } = stubDeploy(() => ({ ...WITH_TESTS, autoFixTests: { enabled: true, environmentId: TESTED.id, maxAttempts: 3, armedBy: KAI } }));
      await act(async () => { root.render(<DeployAutomationSection project={WITH_TESTS} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(container.textContent).toContain('When a deploy fails — its tests or its deploy command — starts a job to fix it.');
      await act(async () => { sw().click(); });
      await flush();
      expect(calls).toEqual([{ enabled: true, environmentId: TESTED.id }]);
      expect(useProjectStore.getState().projects.get('p1')?.autoFixTests?.enabled).toBe(true);
    });

    it('is unavailable until an environment has a deploy command', async () => {
      linked();
      const noCommand: Project = { ...PROJECT, deployConfig: { environments: [{ ...PROD, command: '' }] } };
      stubDeploy(() => noCommand);
      await act(async () => { root.render(<DeployAutomationSection project={noCommand} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(sw().disabled).toBe(true);
      expect(container.textContent).toContain('Set up a deploy environment first.');
    });

    // Regression: Fix failed tests was on for an environment whose
    // tests were skipped on the run; the deploy command failed, and no fix
    // job started. An environment with no test command can now be chosen.
    it('works for an environment that runs no tests', async () => {
      linked({ autoMergeEnabled: true });
      stubDeploy(() => PROJECT);
      const on: Project = { ...PROJECT, autoFixTests: { enabled: true, environmentId: PROD.id, maxAttempts: 3, armedBy: KAI } };
      await act(async () => { root.render(<DeployAutomationSection project={on} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      expect(sw().disabled).toBe(false);
      expect(container.querySelector('[data-testid="auto-fix-tests"]')!.querySelector('[role="status"]')).toBeNull();
    });

    it('a merge gap links to Jobs settings, where merging is set', async () => {
      linked({ autoMergeEnabled: false });
      stubDeploy(() => WITH_TESTS);
      const opened: string[] = [];
      const on: Project = { ...WITH_TESTS, autoFixTests: { enabled: true, environmentId: TESTED.id, maxAttempts: 3, armedBy: KAI } };
      await act(async () => {
        root.render(<DeployAutomationSection project={on} onOpenGit={() => {}} onOpenJobs={() => opened.push('jobs')} onOpenEnvironment={() => {}} />);
      });
      await flush();
      const panel = container.querySelector('[data-testid="auto-fix-tests"]')!;
      expect(panel.textContent).toContain('Merge when ready is off — fixes wait for someone to merge them.');
      const open = [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Open Jobs settings')!;
      await act(async () => { open.click(); });
      expect(opened).toEqual(['jobs']);
    });

    it('while on, says who fix jobs start as and what keeps a fix from shipping by itself', async () => {
      linked({ autoMergeEnabled: true, autoMergeUserIds: ['u-other'] });
      const { calls } = stubDeploy(() => WITH_TESTS);
      const on: Project = { ...WITH_TESTS, autoFixTests: { enabled: true, environmentId: TESTED.id, maxAttempts: 3, armedBy: KAI } };
      await act(async () => { root.render(<DeployAutomationSection project={on} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const panel = container.querySelector('[data-testid="auto-fix-tests"]')!;
      expect(panel.textContent).toContain('Fix tasks are filed as Ada; the jobs run as Fix failed deploys’ own.');
      // Its own fixes merge as the loop's — whoever is on the "whose work" list.
      expect(panel.textContent).not.toContain('isn’t on the Merge when ready list');
      // A merged fix redeploys its own environment, whatever Deploy after merging says.
      expect(panel.textContent).not.toContain('Deploy after merging');
      expect(panel.textContent).not.toContain('won’t redeploy');
      expect((container.querySelector('#auto-fix-tries') as HTMLInputElement).value).toBe('3');

      const env = container.querySelector('#auto-fix-env') as HTMLSelectElement;
      await act(async () => {
        env.value = STAGING.id;
        env.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(calls).toEqual([{ environmentId: STAGING.id }]);
    });

    it('with merging and deploying after merging on for its environment, names no gap', async () => {
      linked({ autoMergeEnabled: true, autoMergeUserIds: ['u-kai'] });
      stubDeploy(() => WITH_TESTS);
      const loop: Project = {
        ...WITH_TESTS,
        autoDeploy: { enabled: true, environmentId: TESTED.id, delayMs: 0 },
        autoFixTests: { enabled: true, environmentId: TESTED.id, maxAttempts: 3, armedBy: KAI },
        autoFixTestsState: { environmentId: TESTED.id, attempts: 1, lastRecordId: 'r1', lastCommitSha: 's', lastTodoId: 't1', lastJobId: 'j1', lastStartedAt: 1 },
      };
      await act(async () => { root.render(<DeployAutomationSection project={loop} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const panel = container.querySelector('[data-testid="auto-fix-tests"]')!;
      expect(panel.textContent).not.toContain('wait for someone');
      expect(panel.querySelector('[data-testid="auto-fix-tests-state"]')!.textContent).toContain('Fix 1 of 3 started since the last successful deploy.');
    });

    it('says when merged fixes cannot redeploy the environment: it deploys another branch', async () => {
      linked({ autoMergeEnabled: true, autoMergeUserIds: ['u-kai'] });
      const stagingTested = { ...STAGING, testCommand: 'pnpm test' };
      const project: Project = {
        ...PROJECT,
        deployConfig: { environments: [stagingTested, PROD] },
        autoFixTests: { enabled: true, environmentId: stagingTested.id, maxAttempts: 3, armedBy: KAI },
      };
      stubDeploy(() => project);
      await act(async () => { root.render(<DeployAutomationSection project={project} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const panel = container.querySelector('[data-testid="auto-fix-tests"]')!;
      expect(panel.textContent).toContain('staging deploys staging, but fixes merge into main — merged fixes won’t redeploy it.');
    });

    it('when it gave up, says so and starts again', async () => {
      linked();
      const { resets } = stubDeploy(() => WITH_TESTS);
      const stopped: Project = {
        ...WITH_TESTS,
        autoFixTests: { enabled: true, environmentId: TESTED.id, maxAttempts: 3, armedBy: KAI },
        autoFixTestsState: { environmentId: TESTED.id, attempts: 3, lastRecordId: 'r3', lastCommitSha: 's', lastTodoId: 't3', lastJobId: 'j3', lastStartedAt: 1, stoppedAt: 2 },
      };
      await act(async () => { root.render(<DeployAutomationSection project={stopped} onOpenGit={() => {}} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />); });
      await flush();
      const state = container.querySelector('[data-testid="auto-fix-tests-state"]')!;
      expect(state.textContent).toContain('Stopped: the deploy still failed after 3 fix jobs.');
      const again = [...state.querySelectorAll('button')].find((b) => b.textContent?.includes('Start again'))!;
      await act(async () => { again.click(); });
      await flush();
      expect(resets).toEqual(['p1']);
    });
  });

  it('without a linked repository, offers to link one instead of the switches', async () => {
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: null } } });
    const opened: string[] = [];
    await act(async () => {
      root.render(<DeployAutomationSection project={{ ...PROJECT, github: null }} onOpenGit={() => opened.push('git')} onOpenJobs={() => {}} onOpenEnvironment={() => {}} />);
    });
    await flush();
    expect(container.querySelector('[role="switch"]')).toBeNull();
    const link = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Link a repository')!;
    await act(async () => { link.click(); });
    expect(opened).toEqual(['git']);
  });
});
