// @vitest-environment jsdom
/**
 * The stored project changes under the open settings form (the agent adds a
 * deploy environment, a teammate renames the project): an untouched field
 * follows it; a field the person edited keeps their edit. Before, the form
 * kept the value it loaded, showed the stored change as an unsaved edit, and
 * Save wrote the old value back over it.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { DeployEnvironment, Project } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../components/PermissionOverrides', () => ({ PermissionOverrides: () => null }));
vi.mock('./projectSettings/SandboxSection', () => ({ SandboxSection: () => null }));
vi.mock('./projectSettings/useSandboxState', () => ({
  useSandboxState: () => ({ state: null, loading: false, error: null, refresh: async () => {} }),
}));
vi.mock('./projectSettings/DeploySection', () => ({
  DeploySection: ({ environments }: { environments: DeployEnvironment[] }) => (
    <ul data-testid="deploy-envs">{environments.map((e) => <li key={e.id}>{e.name}</li>)}</ul>
  ),
}));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../stores/projectStore', () => ({
  useProjectStore: (sel: any) => sel({ updateProject: async () => {}, deleteProject: async () => {} }),
}));

import { ProjectSettingsPage } from './ProjectSettingsPage';

const env = (id: string, name: string) => ({ id, name, command: `deploy ${id}`, color: '#000' }) as DeployEnvironment;
const base: Project = {
  id: 'p1', serverId: 's', name: 'Hooli', icon: null, color: null,
  startingFolder: '/x', tabs: [{ id: 'folder', type: 'folder' }] as any,
  sortOrder: 0, createdAt: 0, updatedAt: 0,
  deployConfig: { environments: [env('e1', 'release patch')] },
} as Project;

const page = (project: Project, section: string) => (
  <MemoryRouter initialEntries={[`/project/p1/settings?section=${section}`]}><ProjectSettingsPage project={project} syncSectionToUrl /></MemoryRouter>
);

afterEach(() => cleanup());

describe('the stored project changes while settings are open', () => {
  it('an untouched deploy list shows the environment added elsewhere', () => {
    const { rerender } = render(page(base, 'deploy'));
    expect(screen.getByTestId('deploy-envs').textContent).toBe('release patch');
    rerender(page({ ...base, deployConfig: { environments: [env('e1', 'release patch'), env('e2', 'api (api.example.com)')] } } as Project, 'deploy'));
    expect(screen.getByTestId('deploy-envs').textContent).toBe('release patchapi (api.example.com)');
  });

  it('an untouched name follows the stored one; an edited one keeps the edit', () => {
    const { rerender } = render(page(base, 'general'));
    const input = () => screen.getByDisplayValue(/Hooli|Renamed|Mine/) as HTMLInputElement;
    rerender(page({ ...base, name: 'Renamed' }, 'general'));
    expect(input().value).toBe('Renamed');
    fireEvent.change(input(), { target: { value: 'Mine' } });
    rerender(page({ ...base, name: 'Renamed again' }, 'general'));
    expect(input().value).toBe('Mine');
  });
});
