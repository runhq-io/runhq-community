// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { GettingStartedPanel } from './GettingStartedPanel';

// react-i18next mock: t() returns the key (matches sibling component tests).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));


const launch = vi.fn();
vi.mock('@/components/build/useBuildLaunch', () => ({
  useBuildLaunch: () => ({ launch, launching: false, error: null, clearError: () => {}, reset: () => {} }),
}));

afterEach(() => {
  cleanup();
  launch.mockReset();
});

function renderPanel(isAdmin: boolean, onCreateProject = vi.fn()) {
  render(
    <GettingStartedPanel
      isAdmin={isAdmin}
      onCreateProject={onCreateProject}
      onCreateAgent={() => {}}
      onInviteMember={() => {}}
    />,
  );
  return { onCreateProject };
}

describe('GettingStartedPanel', () => {
  it('leads with the build prompt rather than a list of buttons', () => {
    renderPanel(true);
    expect(screen.getByRole('textbox', { name: 'buildHeadline' })).toBeTruthy();
    expect(screen.getByText('buildStart')).toBeTruthy();
  });

  it('still offers both project paths and reports the chosen mode', () => {
    const { onCreateProject } = renderPanel(true);

    fireEvent.click(screen.getByText('buildImportInstead'));
    expect(onCreateProject).toHaveBeenLastCalledWith('github');

    fireEvent.click(screen.getByText('buildBlankInstead'));
    expect(onCreateProject).toHaveBeenLastCalledWith('blank');
  });

  it('starts a build from the typed prompt', () => {
    renderPanel(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'buildHeadline' }), {
      target: { value: 'a habit tracker with streaks' },
    });
    fireEvent.click(screen.getByText('buildStart'));

    expect(launch).toHaveBeenCalledWith({
      prompt: 'a habit tracker with streaks',
      projectName: 'Habit Tracker',
      coder: 'claude-code',
    });
  });

  it('hides project creation — and the build prompt — from non-admins', () => {
    renderPanel(false);

    expect(screen.queryByText('buildImportInstead')).toBeNull();
    expect(screen.queryByText('buildBlankInstead')).toBeNull();
    // A member cannot create a project, so the composer would only ever 403.
    expect(screen.queryByRole('textbox', { name: 'buildHeadline' })).toBeNull();
    // Inviting teammates stays available to everyone.
    expect(screen.getByText('buildInviteInstead')).toBeTruthy();
  });
});
