// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { WorktreeRulesSection } from './WorktreeRulesSection';

beforeEach(() => {
  (globalThis as any).window.server = {
    worktreeRules: {
      getState: vi.fn().mockResolvedValue({
        projectId: 'p1', enabled: true, deniedGlobs: ['.env', '.env.*'], trackedMatches: ['packages/web/.env'],
      }),
      setEnabled: vi.fn(), setDeniedGlobs: vi.fn(),
      onChanged: vi.fn().mockReturnValue(() => {}),
    },
  };
});

describe('WorktreeRulesSection', () => {
  it('renders the toggle, globs, and the committed-secret warning', async () => {
    render(<WorktreeRulesSection projectId="p1" />);
    // NOTE: this repo doesn't have @testing-library/jest-dom wired up (no
    // other client test uses `.toBeInTheDocument()`/`.toBeChecked()` — see
    // TaskDeepLink.test.tsx using `.toBeTruthy()`/`.textContent`), so these
    // assertions use vanilla Vitest/DOM equivalents instead of jest-dom
    // matchers, preserving the brief's intent.
    await waitFor(() => expect(screen.getByText('.env.*')).toBeTruthy());
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/packages\/web\/\.env/)).toBeTruthy();
    expect(screen.getByText(/git history/i)).toBeTruthy();
  });
});
