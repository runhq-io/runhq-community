import { fireEvent, screen } from '@testing-library/react';

/**
 * Open the job header's [⋯] menu and return its panel.
 *
 * The header keeps only the task status and the merge status on its row; the
 * branch, the refresh lever, the PR audit, "View task", the preview control
 * and the API cost live behind this trigger (see JobHeaderMenu). Tests that
 * assert on any of those go through here, so the trigger's identity is
 * written down once.
 */
export function openJobHeaderMenu(): HTMLElement {
  fireEvent.click(screen.getByTestId('job-header-menu-trigger'));
  return screen.getByTestId('job-header-menu');
}

/** Is the [⋯] menu offered at all? (It is not when it would be empty.) */
export function jobHeaderMenuTrigger(): HTMLElement | null {
  return screen.queryByTestId('job-header-menu-trigger');
}
