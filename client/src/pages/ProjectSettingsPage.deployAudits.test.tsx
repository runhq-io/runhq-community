// @vitest-environment jsdom
/**
 * Deploy audits ride in the same `deployConfig` draft as the environments and
 * the same Save bar commits both. The workspace replaces the whole deploy
 * config on save, so a save from either half must carry the other: editing an
 * environment must not drop the audits, and editing an audit must send them.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { DeployAudit, DeployEnvironment, Project } from '@runhq/server-protocol';
import { deployAuditPreset } from '@runhq/server-protocol';

// Stable across renders, as the real hooks' values are: a fresh object per render
// feeds the page's effects and loops once anything awaits.
const { updateProject, NO_CHANNELS, SANDBOX, REPO, STORE } = vi.hoisted(() => {
  const updateProject = vi.fn(async () => {});
  return {
    updateProject,
    NO_CHANNELS: [],
    SANDBOX: { state: null, loading: false, error: null, refresh: async () => {} },
    REPO: { fetchBranches: () => Promise.resolve({ branches: [], current: '' }) },
    STORE: { updateProject, deleteProject: async () => {} },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../components/PermissionOverrides', () => ({ PermissionOverrides: () => null }));
vi.mock('./projectSettings/SandboxSection', () => ({ SandboxSection: () => null }));
vi.mock('./projectSettings/useSandboxState', () => ({
  useSandboxState: () => SANDBOX,
}));
vi.mock('./projectSettings/DeployAutomationSection', () => ({ DeployAutomationSection: () => null }));
vi.mock('../hooks/useProjectRepo', () => ({
  useProjectRepo: () => REPO,
}));
vi.mock('../api/projectSetupApi', () => ({
  analyzeDeploySetup: () => Promise.resolve({ environments: [], confidence: 'low', rationale: '' }),
}));
vi.mock('@runhq/ui', async (orig) => ({
  ...(await orig<typeof import('@runhq/ui')>()),
  useChannelsByProject: () => NO_CHANNELS,
  useProjectStore: (sel: any) => sel(STORE),
}));
vi.mock('@/stores/todoStore', () => ({ useTodoStore: (sel: any) => sel({ createTodo: vi.fn(), requestViewTask: vi.fn() }) }));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { DEPLOY_AUDITS_NOT_STORED_MESSAGE } from '@runhq/ui';
import { ProjectSettingsPage } from './ProjectSettingsPage';

const ENV: DeployEnvironment = { id: 'denv_prod', name: 'production', branch: 'main', command: 'deploy prod', onDeploySuccess: 'none' };
const AUDIT: DeployAudit = {
  id: 'daud_sec',
  name: 'Security',
  kind: 'security',
  instructions: 'Audit it.',
  skillUrl: 'https://github.com/cloudflare/security-audit-skill',
  scope: 'changes',
  blockAt: 'high',
  enabled: true,
};
const project = (deployConfig: Project['deployConfig']): Project =>
  ({
    id: 'p1', serverId: 's', name: 'Hooli', icon: null, color: null,
    startingFolder: '/x', tabs: [{ id: 'folder', type: 'folder' }] as any,
    sortOrder: 0, createdAt: 0, updatedAt: 0, deployConfig,
  }) as Project;

const page = (p: Project, tab?: string) => (
  <MemoryRouter initialEntries={[`/project/p1/settings?section=deploy${tab ? `&tab=${tab}` : ''}`]}><ProjectSettingsPage project={p} syncSectionToUrl /></MemoryRouter>
);
// handleSave calls updateProject before its first await, so the click alone
// records the payload.
const save = () => {
  fireEvent.click(screen.getByText('saveChanges'));
  expect(updateProject).toHaveBeenCalledTimes(1);
  return (updateProject.mock.calls[0] as unknown as [string, Partial<Project>])[1].deployConfig;
};

beforeEach(() => { updateProject.mockClear(); });
afterEach(() => cleanup());

describe('Settings › Deploy saves audits with the environments', () => {
  it('saving an environment edit keeps the audits', () => {
    render(page(project({ environments: [ENV], audits: [AUDIT] })));
    expect(screen.queryByTestId('project-settings-save-bar')).toBeNull();
    fireEvent.change(screen.getByTestId('deploy-command'), { target: { value: 'deploy prod --now' } });
    expect(save()).toEqual({ environments: [{ ...ENV, command: 'deploy prod --now' }], audits: [AUDIT] });
  });

  it('an added and edited audit is an unsaved change, and Save sends it', () => {
    render(page(project({ environments: [ENV] }), 'audits'));
    expect(screen.queryByTestId('project-settings-save-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('add-deploy-audit'));
    fireEvent.click(screen.getByTestId('add-deploy-audit-security'));
    expect(screen.getByTestId('project-settings-save-bar')).toBeTruthy();
    fireEvent.change(screen.getByTestId('deploy-audit-name'), { target: { value: 'AppSec' } });

    const config = save();
    expect(config?.environments).toEqual([ENV]);
    expect(config?.audits).toHaveLength(1);
    expect(config?.audits?.[0]).toMatchObject({
      name: 'AppSec',
      kind: 'security',
      instructions: deployAuditPreset('security').instructions,
      skillUrl: 'https://github.com/cloudflare/security-audit-skill',
      blockAt: 'high',
      enabled: true,
    });
  });

  it('says so when the server did not store them, and keeps the draft to save again', async () => {
    updateProject.mockRejectedValueOnce(new Error(DEPLOY_AUDITS_NOT_STORED_MESSAGE));
    render(page(project({ environments: [ENV] }), 'audits'));
    fireEvent.click(screen.getByTestId('add-deploy-audit'));
    fireEvent.click(screen.getByTestId('add-deploy-audit-security'));
    fireEvent.click(screen.getByText('saveChanges'));

    expect((await screen.findByRole('alert')).textContent).toBe(DEPLOY_AUDITS_NOT_STORED_MESSAGE);
    expect((screen.getByTestId('deploy-audit-name') as HTMLInputElement).value).toBe('Security');
    expect(screen.queryByText('changesSaved')).toBeNull();
  });

  it('an edit to a stored audit alone is an unsaved change', () => {
    render(page(project({ environments: [ENV], audits: [AUDIT] })));
    fireEvent.click(screen.getByTestId('deploy-tab-audits'));
    fireEvent.click(screen.getByRole('switch', { name: 'Run by default' }));
    expect(save()).toEqual({ environments: [ENV], audits: [{ ...AUDIT, enabled: false }] });
  });

  it('a cooldown saves as whole hours, and clearing it saves none', () => {
    render(page(project({ environments: [ENV], audits: [AUDIT] }), 'audits'));
    fireEvent.change(screen.getByTestId('deploy-audit-cooldown-unit'), { target: { value: 'days' } });
    fireEvent.change(screen.getByTestId('deploy-audit-cooldown'), { target: { value: '3' } });
    expect(save()).toEqual({ environments: [ENV], audits: [{ ...AUDIT, cooldownHours: 72 }] });
  });

  it('a stored cooldown reads in days, and an emptied field drops it', () => {
    render(page(project({ environments: [ENV], audits: [{ ...AUDIT, cooldownHours: 72 }] }), 'audits'));
    expect((screen.getByTestId('deploy-audit-cooldown') as HTMLInputElement).value).toBe('3');
    expect((screen.getByTestId('deploy-audit-cooldown-unit') as HTMLSelectElement).value).toBe('days');
    fireEvent.change(screen.getByTestId('deploy-audit-cooldown'), { target: { value: '' } });
    const [saved] = save()!.audits!;
    expect(saved.cooldownHours).toBeUndefined();
  });
});

describe('Settings › Deploy tabs', () => {
  it('opens on Environments, and a tab is one at a time', () => {
    render(page(project({ environments: [ENV], audits: [AUDIT] })));
    expect(screen.getByTestId('deploy-tab-environments').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('deploy-command')).toBeTruthy();
    expect(screen.queryByTestId('deploy-audits')).toBeNull();
    fireEvent.click(screen.getByTestId('deploy-tab-audits'));
    expect(screen.getByTestId('deploy-audits')).toBeTruthy();
    expect(screen.queryByTestId('deploy-command')).toBeNull();
    fireEvent.click(screen.getByTestId('deploy-tab-tests'));
    expect(screen.getByTestId('structure-tests-button')).toBeTruthy();
  });

  it('?tab= opens that tab', () => {
    render(page(project({ environments: [ENV], audits: [AUDIT] }), 'audits'));
    expect(screen.getByTestId('deploy-tab-audits').getAttribute('aria-selected')).toBe('true');
  });
});
