// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ProjectWorkspaceView } from './ProjectWorkspaceView';
import type { Project, ProjectTabEntry } from '@runhq/server-protocol';

// react-i18next mock: t() returns the key (matches sibling component tests).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('./ProjectHeaderBar', () => ({
  ProjectHeaderBar: () => <div>HEADER</div>,
}));
// Stub the leaf engine; surface the tab types it receives so the
// "Preview shows browser/terminal previews only" contract is genuinely asserted.
vi.mock('./PreviewView', () => ({
  WorkspaceTabs: ({ tabs }: { tabs: ProjectTabEntry[] }) => (
    <div data-testid="ws-tab-types">{tabs.map((t) => t.type).join(',')}</div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const project = (tabs: any): Project => ({
  id: 'p1', serverId: 's', name: 'P', startingFolder: '/app/data/home/x',
  sortOrder: 0, createdAt: 0, updatedAt: 0, tabs,
} as Project);

describe('ProjectWorkspaceView', () => {
  it('shows the configured browser/terminal previews and excludes the Folder intrinsic', () => {
    render(<ProjectWorkspaceView project={project([
      { id: 'folder', type: 'folder' },
      { id: 'b1', type: 'browser', url: 'http://localhost:3000' },
      { id: 't1', type: 'terminal', command: 'pnpm dev' },
    ])} isAdmin />);
    expect(screen.getByTestId('ws-tab-types').textContent).toBe('browser,terminal');
  });

  it('excludes both the legacy Activity tab and the Folder intrinsic', () => {
    render(<ProjectWorkspaceView project={project([
      { id: 'activity', type: 'activity' },
      { id: 'folder', type: 'folder' },
    ])} isAdmin />);
    // Neither intrinsic is a preview tab → the strip is empty.
    expect(screen.getByTestId('ws-tab-types').textContent).toBe('');
  });
});
