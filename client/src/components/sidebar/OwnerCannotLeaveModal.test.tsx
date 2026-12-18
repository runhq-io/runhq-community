// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
// Real catalogs: the modal's buttons come from the shared `common` namespace,
// which has no inline English default to fall back on.
import '../../i18n';
import { OwnerCannotLeaveModal } from './SidebarModals';

describe('OwnerCannotLeaveModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <OwnerCannotLeaveModal open={false} onClose={vi.fn()} onGoToSettings={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('explains why the owner cannot leave and points at Server Settings', () => {
    render(<OwnerCannotLeaveModal open onClose={vi.fn()} onGoToSettings={vi.fn()} />);
    // Title + body communicate the owner-can't-leave rule.
    expect(screen.getByText(/workspace owner/i)).toBeTruthy();
    expect(screen.getByText(/can't leave this workspace/i)).toBeTruthy();
    expect(screen.getByText(/delete the workspace from Server Settings/i)).toBeTruthy();
  });

  it('wires the CTA to Server Settings and the secondary button to close', () => {
    const onGoToSettings = vi.fn();
    const onClose = vi.fn();
    render(<OwnerCannotLeaveModal open onClose={onClose} onGoToSettings={onGoToSettings} />);

    fireEvent.click(screen.getByText(/Open Server Settings/i));
    expect(onGoToSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText(/^Close$/i));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
