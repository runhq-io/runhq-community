// @vitest-environment jsdom
/**
 * ServerAiBanner: the workspace's own AI has nothing to run on (`/info`
 * `serverAi.provider === null`, RunHQ Free with no coder signed in). One
 * sentence and its own fix for the owner; a member is told, with nothing to press.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAutoHealStore, useConnectionStore, useServerStatusStore } from '@runhq/ui';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('./CoderSignInDialog', () => ({
  CoderSignInDialog: ({ coder, onClose }: { coder: string; onClose: () => void }) => (
    <div data-testid="sign-in-dialog">{coder}<button type="button" onClick={onClose}>close</button></div>
  ),
}));

import ServerAiBanner from './ServerAiBanner';

const NO_PROVIDER = { provider: null, hostedAi: false, coderSignInOwnerOnly: true } as const;
const getServerInfo = vi.fn();

beforeEach(() => {
  useAutoHealStore.getState().reset();
  useConnectionStore.setState({ connected: true, isOwner: true } as never);
  useServerStatusStore.setState({ serverAi: NO_PROVIDER });
  getServerInfo.mockReset().mockResolvedValue({ version: 'v1', serverAi: { ...NO_PROVIDER, provider: 'claude-code' } });
  (window as unknown as { server: unknown }).server = { getServerInfo };
});
afterEach(cleanup);

describe('ServerAiBanner', () => {
  it('the owner gets the sentence and Sign in to Claude, and the row leaves once the server has a model', async () => {
    render(<ServerAiBanner />);
    expect(screen.getByTestId('server-ai-sign-in').textContent).toBe('aiSignInRequired');
    fireEvent.click(screen.getByText('signInClaude'));
    expect(screen.getByTestId('sign-in-dialog').textContent).toContain('claude');
    fireEvent.click(screen.getByText('close'));
    await waitFor(() => expect(screen.queryByTestId('server-ai-sign-in')).toBeNull());
    expect(getServerInfo).toHaveBeenCalled();
    expect(useServerStatusStore.getState().serverAi?.provider).toBe('claude-code');
  });

  it('Codex is its own quiet choice', () => {
    render(<ServerAiBanner />);
    fireEvent.click(screen.getByText('signInCodex'));
    expect(screen.getByTestId('sign-in-dialog').textContent).toContain('codex');
  });

  it('a member is told the owner signs in, with nothing to press', () => {
    useConnectionStore.setState({ isOwner: false } as never);
    render(<ServerAiBanner />);
    expect(screen.getByTestId('server-ai-sign-in').textContent).toBe('aiSignInRequiredMember');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('nothing while the server has a model, reports none, or is not connected', () => {
    useServerStatusStore.setState({ serverAi: { ...NO_PROVIDER, provider: 'runhq-hosted' } });
    const { unmount } = render(<ServerAiBanner />);
    expect(screen.queryByTestId('server-ai-sign-in')).toBeNull();
    unmount();
    useServerStatusStore.setState({ serverAi: null });
    render(<ServerAiBanner />).unmount();
    expect(screen.queryByTestId('server-ai-sign-in')).toBeNull();
    useServerStatusStore.setState({ serverAi: NO_PROVIDER });
    useConnectionStore.setState({ connected: false } as never);
    render(<ServerAiBanner />);
    expect(screen.queryByTestId('server-ai-sign-in')).toBeNull();
  });
});
