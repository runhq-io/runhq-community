// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DeleteProjectModal } from './DeleteProjectModal';

// No i18n instance is initialized in tests, so resolve translations to the
// English defaults / raw values the component passes in.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, arg?: unknown) => {
      if (typeof arg === 'string') return arg;
      if (key === 'deleteProject') return 'Delete Project';
      if (key === 'cancel') return 'Cancel';
      if (key === 'close') return 'Close';
      if (key === 'deleting') return 'Deleting...';
      if (key === 'deleteConfirmation') {
        return `Delete "${(arg as { name: string })?.name}"? This cannot be undone.`;
      }
      return key;
    },
  }),
  Trans: ({ values }: { values?: { name?: string } }) => (
    <span>To confirm, type {values?.name} below:</span>
  ),
}));

let onConfirm: Mock<(confirmedName: string) => Promise<void>>;
let onCancel: Mock<() => void>;

function renderModal(projectName = 'Alpha') {
  return render(
    <DeleteProjectModal projectName={projectName} onConfirm={onConfirm} onCancel={onCancel} />,
  );
}

/** The confirm button (the submit one, not the header's close or Cancel). */
function deleteButton() {
  return screen.getByRole('button', { name: /Delete Project/i }) as HTMLButtonElement;
}

beforeEach(() => {
  onConfirm = vi.fn().mockResolvedValue(undefined);
  onCancel = vi.fn();
});

describe('DeleteProjectModal', () => {
  it('disables the delete button until the exact project name is typed', () => {
    renderModal();
    expect(deleteButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    expect(deleteButton().disabled).toBe(false);
  });

  it('keeps delete disabled for a partial or wrong name', () => {
    renderModal();
    const input = screen.getByLabelText('Project name');

    fireEvent.change(input, { target: { value: 'Alph' } });
    expect(deleteButton().disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'Bravo' } });
    expect(deleteButton().disabled).toBe(true);
  });

  it('is case-sensitive — matching the server’s comparison', () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'alpha' } });
    expect(deleteButton().disabled).toBe(true);
  });

  it('tolerates surrounding whitespace, and confirms with the trimmed name', async () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: '  Alpha  ' } });
    expect(deleteButton().disabled).toBe(false);

    fireEvent.click(deleteButton());
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith('Alpha'));
  });

  it('does not delete on a click while the name is unconfirmed', () => {
    renderModal();
    fireEvent.click(deleteButton());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('cancels without deleting', () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalled();
  });

  it('surfaces a server rejection inline and stays open', async () => {
    onConfirm = vi.fn().mockRejectedValue(new Error('Project name does not match'));
    renderModal();
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    fireEvent.click(deleteButton());

    // The failure must be visible — not a dialog that closes on a project that
    // still exists.
    await waitFor(() => expect(screen.getByText('Project name does not match')).toBeTruthy());
    expect(onCancel).not.toHaveBeenCalled();
    expect(deleteButton().disabled).toBe(false);
  });
});
