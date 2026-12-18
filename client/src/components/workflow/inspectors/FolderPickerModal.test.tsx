// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FolderPickerModal } from './FolderPickerModal.js';

afterEach(() => {
  cleanup();
  delete (window as any).server;
});

beforeEach(() => {
  vi.clearAllMocks();
  (window as any).server = {
    files: {
      listDir: vi.fn(async (dirPath: string) => {
        if (dirPath === '/home/runner') {
          return {
            success: true,
            files: [
              { name: 'projects', path: '/home/runner/projects', isDirectory: true },
              { name: '.config', path: '/home/runner/.config', isDirectory: true },
              { name: 'README.md', path: '/home/runner/README.md', isDirectory: false },
            ],
          };
        }
        if (dirPath === '/') {
          return {
            success: true,
            files: [
              { name: 'home', path: '/home', isDirectory: true },
            ],
          };
        }
        return { success: false, error: 'Directory not found' };
      }),
    },
  };
});

describe('FolderPickerModal', () => {
  it('renders nothing when closed', () => {
    render(
      <FolderPickerModal
        open={false}
        initialPath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders the dialog when open and lists folders only', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('projects')).toBeTruthy());
    // file entries should be filtered out
    expect(screen.queryByText('README.md')).toBeNull();
  });

  it('falls back to / when initialPath is empty', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath=""
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('home')).toBeTruthy());
  });

  it('Pick calls onPick with the currently displayed path', async () => {
    const onPick = vi.fn();
    render(
      <FolderPickerModal
        open={true}
        initialPath="/home/runner"
        onPick={onPick}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByText('projects'));
    fireEvent.click(screen.getByRole('button', { name: /^pick$/i }));
    expect(onPick).toHaveBeenCalledWith('/home/runner');
  });

  it('Cancel calls onClose, not onPick', async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(
      <FolderPickerModal
        open={true}
        initialPath="/home/runner"
        onPick={onPick}
        onClose={onClose}
      />,
    );
    await waitFor(() => screen.getByText('projects'));
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(onClose).toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
  });

  it('hides hidden entries when "Show hidden" is unchecked', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByText('projects'));
    expect(screen.getByText('.config')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /show hidden/i }));
    expect(screen.queryByText('.config')).toBeNull();
  });

  it('falls back to homePath when initialPath is empty', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath=""
        homePath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('projects')).toBeTruthy());
  });

  it('shows a Home button when homePath is set; clicking it navigates there', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath="/"
        homePath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByText('home'));
    const homeBtn = screen.getByTitle('Go to /home/runner');
    fireEvent.click(homeBtn);
    await waitFor(() => expect(screen.getByText('projects')).toBeTruthy());
  });

  it('hides the Home button when homePath is not set', async () => {
    render(
      <FolderPickerModal
        open={true}
        initialPath="/home/runner"
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => screen.getByText('projects'));
    expect(screen.queryByTitle(/^Go to /)).toBeNull();
  });
});
