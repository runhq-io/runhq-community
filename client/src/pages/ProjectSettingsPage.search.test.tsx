// @vitest-environment jsdom
/**
 * The search over Project settings' rail: typing lists hits from every section
 * in place of the rail; Enter (or a click) opens the hit's section and tab and
 * points at the field there; Escape clears the search without leaving the page.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { DeployEnvironment, Project } from '@runhq/server-protocol';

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

import { ProjectSettingsPage } from './ProjectSettingsPage';

const ENV: DeployEnvironment = { id: 'denv_prod', name: 'production', branch: 'main', command: 'deploy prod', onDeploySuccess: 'none' };
const PROJECT = {
  id: 'p1', serverId: 's', name: 'Hooli', icon: null, color: null,
  startingFolder: '/x', tabs: [{ id: 'folder', type: 'folder' }] as any,
  sortOrder: 0, createdAt: 0, updatedAt: 0, deployConfig: { environments: [ENV] },
} as Project;

const onBack = vi.fn();
const renderPage = () => render(
  <MemoryRouter initialEntries={['/project/p1/settings']}>
    <ProjectSettingsPage project={PROJECT} onBack={onBack} syncSectionToUrl />
  </MemoryRouter>,
);
const searchBox = () => screen.getByTestId('project-settings-search') as HTMLInputElement;
const hits = () => screen.getAllByRole('option').map((o) => o.textContent);

beforeEach(() => {
  onBack.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => cleanup());

describe('Project settings search', () => {
  it('lists hits from other sections in place of the rail', () => {
    renderPage();
    const rail = () => screen.getByRole('navigation', { name: 'Project settings' });
    expect(rail().textContent).toContain('sectionSecrets');
    fireEvent.change(searchBox(), { target: { value: 'deploy comm' } });
    expect(rail().textContent).not.toContain('sectionSecrets');
    expect(hits()[0]).toBe('Deploy commandDeploy › Environments');
  });

  it('Enter opens the hit\'s section and tab, and points at the field', async () => {
    renderPage();
    fireEvent.change(searchBox(), { target: { value: 'deploy command' } });
    await act(async () => { fireEvent.keyDown(searchBox(), { key: 'Enter' }); });
    expect(screen.getByRole('tab', { name: /Environments/ }).getAttribute('aria-selected')).toBe('true');
    const input = screen.getByTestId('deploy-command');
    expect(document.activeElement).toBe(input);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(input.closest('.ring-2')).toBeTruthy();
    // The hits stay, the opened one marked, so the next can be tried.
    expect(screen.getAllByRole('option')[0].className).toContain('bg-slate-700/70');
  });

  it('arrow keys move the marked hit, and a click opens one', () => {
    renderPage();
    fireEvent.change(searchBox(), { target: { value: 'trusted' } });
    expect(hits()).toEqual(['Trusted projectsectionSandbox › Jobs and terminals']);
    fireEvent.change(searchBox(), { target: { value: 'merge' } });
    const options = () => screen.getAllByRole('option');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(searchBox(), { key: 'ArrowDown' });
    expect(options()[1].getAttribute('aria-selected')).toBe('true');
    fireEvent.change(searchBox(), { target: { value: 'trusted' } });
    fireEvent.click(screen.getAllByRole('option')[0]);
    fireEvent.change(searchBox(), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'sectionSandbox' }).getAttribute('aria-current')).toBe('page');
  });

  it('says when nothing matches', () => {
    renderPage();
    fireEvent.change(searchBox(), { target: { value: 'qqqq' } });
    expect(screen.getByRole('status').textContent).toBe('searchSettingsNoMatch');
  });

  it('Escape clears the search and stays on the page; a second Escape leaves', () => {
    renderPage();
    fireEvent.change(searchBox(), { target: { value: 'git' } });
    fireEvent.keyDown(searchBox(), { key: 'Escape' });
    expect(searchBox().value).toBe('');
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(searchBox(), { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
