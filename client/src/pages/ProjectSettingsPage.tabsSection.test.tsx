// @vitest-environment jsdom
/**
 * Bug #2 gate — the project preview-tab editor must live in its OWN settings
 * section ("Preview"), not buried inside "General".
 *
 * Asserts: (1) a distinct "Preview" nav item exists; (2) the General section
 * does NOT render the tabs editor; (3) selecting the Preview section renders
 * the preview editor (`PreviewItemsEditor`).
 *
 * Only leaf side-effect deps (i18n, sandbox state hook's server calls,
 * PermissionOverrides) are stubbed. The ProjectSettingsPage component,
 * its section switch, SECTION_DEFS, and the editor mount are all REAL.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Project } from '@runhq/server-protocol';

// i18n: return the key so labels are stable & assertable.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// Mark the real editor so we can detect WHICH section mounts it without
// pulling its drag/instance internals into a unit test.
vi.mock('./projectSettings/PreviewItemsEditor', () => ({
  PreviewItemsEditor: () => <div data-testid="tabs-editor">TABS_EDITOR</div>,
}));
vi.mock('../components/PermissionOverrides', () => ({
  PermissionOverrides: () => <div>PERMS</div>,
}));
vi.mock('./projectSettings/SandboxSection', () => ({
  SandboxSection: () => <div>SANDBOX</div>,
}));
vi.mock('./projectSettings/useSandboxState', () => ({
  useSandboxState: () => ({ state: null, loading: false, error: null, refresh: async () => {} }),
}));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../stores/projectStore', () => ({
  useProjectStore: (sel: any) => sel({ updateProject: async () => {}, deleteProject: async () => {} }),
}));

import { ProjectSettingsPage } from './ProjectSettingsPage';

const project: Project = {
  id: 'p1', serverId: 's', name: 'P', icon: null, color: null,
  startingFolder: '/x', tabs: [{ id: 'folder', type: 'folder' }] as any,
  sortOrder: 0, createdAt: 0, updatedAt: 0,
};

afterEach(() => cleanup());

describe('Bug #2 — Preview is its own settings section', () => {
  it('renders a distinct "Preview" nav item, named as the tool is', () => {
    render(<MemoryRouter><ProjectSettingsPage project={project} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Preview' })).toBeTruthy();
  });

  it('General section does NOT render the tabs editor', () => {
    render(<MemoryRouter><ProjectSettingsPage project={project} /></MemoryRouter>);
    // Default section is "general".
    expect(screen.queryByTestId('tabs-editor')).toBeNull();
  });

  it('selecting the Preview section renders the preview editor', () => {
    render(<MemoryRouter><ProjectSettingsPage project={project} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByTestId('tabs-editor')).toBeTruthy();
  });
});
