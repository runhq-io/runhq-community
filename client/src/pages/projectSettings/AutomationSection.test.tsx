// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AutomationSection } from './AutomationSection';
import type { Project } from '@runhq/server-protocol';
import { useConnectionStore, useProjectStore, useUserDirectoryStore } from '@runhq/ui';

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

describe('AutomationSection', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(() => { stubServer(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  it('"Merge when ready" lists whose work merges itself right under the switch', async () => {
    useUserDirectoryStore.setState({ byServer: new Map(), inFlight: new Set(), failed: new Set() });
    useConnectionStore.setState({ serverId: 'ws1', isOwner: true } as never);
    (window as any).server.cloud = {
      getServerMembers: async () => ({ success: true, members: [
        { user: { id: 'u-lead', name: 'Morgan Lead' } },
        { user: { id: 'u-new', name: 'Casey New' } },
      ] }),
    };
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u',
      autoMergeEnabled: true, autoMergeUserIds: ['u-lead'],
    } } } });
    await act(async () => { root.render(<AutomationSection project={PROJECT} onOpenGit={() => {}} />); });
    await flush();

    expect(container.textContent).toContain('Whose work merges itself');
    const listed = container.querySelector('ul[aria-label="Whose work merges itself"]')!.textContent;
    expect(listed).toContain('Morgan Lead');
    expect(listed).not.toContain('Casey New');
    // Anyone else is added through the search box under it.
    expect(container.querySelector('input[role="combobox"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Jobs settings');
    useConnectionStore.setState({ serverId: null, isOwner: false } as never);
  });

  it('a non-admin sees "Merge when ready" and its list, read-only', async () => {
    useUserDirectoryStore.setState({ byServer: new Map(), inFlight: new Set(), failed: new Set() });
    useConnectionStore.setState({ serverId: 'ws1', isOwner: false, myPermissions: { manage_project: true } } as never);
    (window as any).server.cloud = { getServerMembers: async () => ({ success: true, members: [{ user: { id: 'u-lead', name: 'Morgan Lead' } }] }) };
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: {
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u',
      autoMergeEnabled: true, autoMergeUserIds: ['u-lead'],
    } } } });
    await act(async () => { root.render(<AutomationSection project={PROJECT} onOpenGit={() => {}} />); });
    await flush();

    const sw = container.querySelector('[role="switch"][aria-label="Auto-merge pull requests"]') as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(container.textContent).toContain('Only admins can change this.');
    expect(container.querySelector('ul[aria-label="Whose work merges itself"]')!.textContent).toContain('Morgan Lead');
    expect(container.querySelector('input[role="combobox"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Remove Morgan Lead"]')).toBeNull();
    useConnectionStore.setState({ serverId: null, isOwner: false, myPermissions: null } as never);
  });

  it('toggles auto-audit for a linked project', async () => {
    let enabled = false;
    const putBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init?: any) => {
      const u = String(url);
      let body: any = { success: true, data: [] };
      if (u.includes('/github/auto-audit')) {
        putBodies.push(JSON.parse(init?.body ?? '{}'));
        enabled = putBodies[putBodies.length - 1].enabled;
        body = { success: true, data: {} };
      } else if (u.includes('/projects/p1/github')) {
        body = { success: true, data: { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u', autoAuditEnabled: enabled } };
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
    }));

    await act(async () => { root.render(<AutomationSection project={PROJECT} onOpenGit={() => {}} />); });
    await flush();

    const toggle = () => container.querySelector('[role="switch"]') as HTMLButtonElement;
    expect(toggle()).not.toBeNull();
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    await act(async () => { toggle().click(); });
    await flush();

    expect(putBodies).toEqual([{ enabled: true }]);
    // the hook reloads the link, so the switch reflects the server state
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  const renderAudit = async (root: Root, container: HTMLDivElement, autoAuditEnabled: boolean) => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      const u = String(url);
      const body = u.includes('/projects/p1/github')
        ? { success: true, data: { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u', autoAuditEnabled } }
        : { success: true, data: [] };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
    }));
    await act(async () => { root.render(<AutomationSection project={PROJECT} onOpenGit={() => {}} />); });
    await flush();
    const sw = container.querySelector('[role="switch"]') as HTMLButtonElement;
    const knob = sw.querySelector('span') as HTMLSpanElement;
    return { sw, knob };
  };

  it('OFF state: slate track + knob left, never the on-looking blue/right', async () => {
    const { sw, knob } = await renderAudit(root, container, false);
    expect(sw.className).toContain('bg-slate-700');
    expect(sw.className).not.toContain('bg-blue-300');
    expect(knob.className).toContain('left-0');
    expect(knob.className).toContain('translate-x-0.5');
    expect(knob.className).not.toContain('translate-x-[18px]');
  });

  it('ON state: blue track + knob right, and never the washed-out opacity-50 dim', async () => {
    const { sw, knob } = await renderAudit(root, container, true);
    expect(sw.className).toContain('bg-blue-300');
    expect(knob.className).toContain('left-0');
    expect(knob.className).toContain('translate-x-[18px]');
    // The original bug: disabled:opacity-50 dimmed an on-toggle into an
    // ambiguous washed-out gray while keeping the knob on the right.
    expect(sw.className).not.toContain('opacity-50');
  });

  it('leaves deploying after merging and fixing failed tests to Deploy settings', async () => {
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: LINK } } });
    await act(async () => { root.render(<AutomationSection project={PROJECT} onOpenGit={() => {}} />); });
    await flush();
    expect(container.querySelector('[role="switch"][aria-label="Auto-merge pull requests"]')).not.toBeNull();
    expect(container.querySelector('[role="switch"][aria-label="Deploy after merging"]')).toBeNull();
    expect(container.querySelector('[role="switch"][aria-label="Fix failed deploys"]')).toBeNull();
  });

  it('without a linked repository, offers to link one instead of the switches', async () => {
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: null } } });
    const opened: string[] = [];
    await act(async () => { root.render(<AutomationSection project={{ ...PROJECT, github: null }} onOpenGit={() => opened.push('git')} />); });
    await flush();
    expect(container.querySelector('[role="switch"]')).toBeNull();
    const link = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Link a repository')!;
    await act(async () => { link.click(); });
    expect(opened).toEqual(['git']);
  });
});
