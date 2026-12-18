// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within, cleanup } from '@testing-library/react';
import '../i18n';
import { ClaudeLoginPanel } from './ClaudeLoginPanel';

const URL = 'https://claude.com/cai/oauth/authorize?code=true&state=x';
const CONSOLE_URL = 'https://platform.claude.com/oauth/authorize?code=true&state=x';
let api: { loginStatus: ReturnType<typeof vi.fn>; loginStart: ReturnType<typeof vi.fn>; loginCode: ReturnType<typeof vi.fn>; loginCancel: ReturnType<typeof vi.fn>; logout: ReturnType<typeof vi.fn> };

function install(status: { loggedIn: boolean; email?: string; apiKeySource?: string; subscriptionType?: string } | null, opts: { unavailable?: boolean } = {}) {
  api = {
    loginStatus: vi.fn().mockResolvedValue(opts.unavailable ? { success: false, code: 'CLAUDE_CHAT_UNAVAILABLE', error: 'confined' } : { success: true, status: status && { authMethod: 'claude.ai', subscriptionType: null, email: null, apiKeySource: null, apiProvider: 'firstParty', ...status }, login: { phase: 'idle' } }),
    loginStart: vi.fn().mockImplementation(async (_id: string, method: string) => ({ success: true, login: { phase: 'awaiting-code', method, url: method === 'console' ? CONSOLE_URL : URL, error: null } })),
    loginCode: vi.fn().mockResolvedValue({ success: true, login: { phase: 'verifying', method: 'claudeai', url: URL } }),
    loginCancel: vi.fn().mockResolvedValue({ success: true, login: { phase: 'idle' } }),
    logout: vi.fn().mockResolvedValue({ success: true, status: { loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'idle' } }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode: api };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ClaudeLoginPanel', () => {
  it('names the never-signed-in case and starts the sign-in from a button, not a terminal', async () => {
    install({ loggedIn: false });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Sign in to Claude to start')).toBeTruthy();
    expect(screen.queryByText(/setup-token/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Sign in to Claude')); });
    expect(api.loginStart).toHaveBeenCalledWith('chan-1', 'claudeai');
    const link = await screen.findByText('Open the Claude sign-in page');
    expect(link.closest('a')?.getAttribute('href')).toBe(URL);
    expect(link.closest('a')?.getAttribute('target')).toBe('_blank');
  });

  it('names the expired case, with the account, and pastes the code back', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Your Claude sign-in has expired')).toBeTruthy();
    expect(screen.getByText(/me@example\.com/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Sign in again')); });
    const input = await screen.findByLabelText('Sign-in code');
    fireEvent.change(input, { target: { value: '  abc#def  ' } });
    await act(async () => { fireEvent.click(screen.getByText('Verify')); });
    expect(api.loginCode).toHaveBeenCalledWith('chan-1', 'abc#def');
  });

  it('shows the CLI\'s rejection and lets the user try again on the same link', async () => {
    install({ loggedIn: false });
    api.loginCode.mockResolvedValue({ success: true, login: { phase: 'awaiting-code', method: 'claudeai', url: URL, error: 'Invalid code. Please make sure the full code was copied.' } });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    const start = await screen.findByText('Sign in to Claude');
    await act(async () => { fireEvent.click(start); });
    fireEvent.change(await screen.findByLabelText('Sign-in code'), { target: { value: 'bad' } });
    await act(async () => { fireEvent.click(screen.getByText('Verify')); });
    expect(await screen.findByText(/Invalid code/)).toBeTruthy();
    expect(screen.getByText('Open the Claude sign-in page')).toBeTruthy();
  });

  it('hands back to the chat once the CLI reports the login, naming the account it is on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install({ loggedIn: false });
    // Opened mid-flow (a reload while the code was being verified): the panel
    // follows that flow to its end.
    api.loginStatus.mockResolvedValue({ success: true, status: { loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'verifying', method: 'claudeai', url: URL } });
    const status = { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' };
    const onSignedIn = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={onSignedIn} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    api.loginStatus.mockResolvedValue({ success: true, status, login: { phase: 'done', status } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    vi.useRealTimers();
    expect(await screen.findByText(/Signed in as me@example\.com/)).toBeTruthy();
    expect(screen.getByText('Claude subscription (Max) · me@example.com')).toBeTruthy();
    fireEvent.click(screen.getByText('Continue'));
    expect(onSignedIn).toHaveBeenCalled();
  });

  it('offers an Anthropic Console (API billing) sign-in as one choice, and runs the same flow behind the Console link', async () => {
    install({ loggedIn: false });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    await screen.findByText('Sign in to Claude to start');
    const group = screen.getByRole('radiogroup', { name: 'Account type' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['Claude subscription', 'Anthropic Console']);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    fireEvent.click(radios[1]);
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/billed per token/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Sign in to Claude')); });
    expect(api.loginStart).toHaveBeenCalledWith('chan-1', 'console');
    const link = await screen.findByText('Open the Anthropic Console sign-in page');
    expect(link.closest('a')?.getAttribute('href')).toBe(CONSOLE_URL);
    expect(screen.getByText('Signing in with Anthropic Console')).toBeTruthy();
  });

  it('signs in again the way the workspace was signed in — a Console account stays a Console account', async () => {
    install({ loggedIn: true, email: 'dev@example.com', apiKeySource: '/login managed key' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Your Claude sign-in has expired')).toBeTruthy();
    expect(screen.getByText(/Anthropic Console — API usage billing · dev@example\.com/)).toBeTruthy();
    const radios = within(screen.getByRole('radiogroup', { name: 'Account type' })).getAllByRole('radio');
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    await act(async () => { fireEvent.click(screen.getByText('Sign in again')); });
    expect(api.loginStart).toHaveBeenCalledWith('chan-1', 'console');
  });

  it('says why a confined job has no sign-in, and offers nothing', async () => {
    install(null, { unavailable: true });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Claude Code chat is not available for this job')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Sign in to Claude$/)).toBeNull());
  });
});

/**
 * `/login` on a workspace that is already signed in, and `/logout`.
 *
 * Both replace or remove the workspace's single shared Claude credential, so
 * what these assert is mostly wording: the panel has to say whose account it
 * is and who else it affects, before anything happens.
 */
describe('ClaudeLoginPanel — switching accounts', () => {
  it('reads as a switch, not as a failure, and names the account being left', async () => {
    install({ loggedIn: true, email: 'me@example.com', subscriptionType: 'max' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('Switch the workspace to another Claude account')).toBeTruthy();
    expect(screen.queryByText('Your Claude sign-in has expired')).toBeNull();
    // Whose account, and that it is the workspace's — said once, in the
    // headline and the replacement line, not in a paragraph.
    expect(screen.getByText(/Claude subscription \(Max\) · me@example\.com/)).toBeTruthy();
    expect(screen.getByText(/replaces the one this workspace uses/)).toBeTruthy();
    // Both methods are still on offer, and the button says what it does.
    expect(within(screen.getByRole('radiogroup', { name: 'Account type' })).getAllByRole('radio')).toHaveLength(2);
    await act(async () => { fireEvent.click(screen.getByText('Switch account')); });
    expect(api.loginStart).toHaveBeenCalledWith('chan-1', 'claudeai');
  });

  it('offers the switch even when an earlier sign-in here finished — that flow is over, not this one', async () => {
    // The server keeps the last flow's outcome (`done`) for as long as it
    // runs. Opening the panel afterwards is a NEW question: an old "Signed in
    // as …" with only Continue left no way to pick a different account.
    install({ loggedIn: true, email: 'me@example.com', subscriptionType: 'max' });
    const status = { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' };
    api.loginStatus.mockResolvedValue({ success: true, status, login: { phase: 'done', status } });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('Switch the workspace to another Claude account')).toBeTruthy();
    expect(screen.queryByText('Continue')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Switch account')); });
    expect(api.loginStart).toHaveBeenCalledWith('chan-1', 'claudeai');
  });

  it('does not replay an earlier flow\'s failure as this one\'s', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    api.loginStatus.mockResolvedValue({ success: true, status: { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' }, login: { phase: 'failed', error: 'Sign-in timed out' } });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('Switch the workspace to another Claude account')).toBeTruthy();
    expect(screen.queryByText(/timed out/)).toBeNull();
  });

  it('lets the user back out to the chat without touching the account', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    const onCancel = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(await screen.findByText('Keep the current account'));
    expect(onCancel).toHaveBeenCalled();
    expect(api.loginStart).not.toHaveBeenCalled();
    expect(api.logout).not.toHaveBeenCalled();
  });
});

describe('ClaudeLoginPanel — signing out', () => {
  it('asks first, naming the account being removed', async () => {
    install({ loggedIn: true, email: 'me@example.com', subscriptionType: 'max' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('Sign the workspace out of Claude?')).toBeTruthy();
    expect(screen.getByText('Claude subscription (Max) · me@example.com')).toBeTruthy();
    // The card is headline + account + two buttons. The explanatory paragraph
    // was removed as clutter; "workspace" survives in the headline, which is
    // where the shared-credential fact needs to be.
    expect(screen.queryByText(/One Claude sign-in serves/)).toBeNull();
    // Nothing has happened yet.
    expect(api.logout).not.toHaveBeenCalled();
  });

  it('does nothing on Cancel', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    const onCancel = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(await screen.findByText('Cancel'));
    expect(api.logout).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalled();
  });

  it('signs out on confirmation and offers the way back in', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByText('Sign the workspace out of Claude?');
    await act(async () => { fireEvent.click(screen.getByText('Sign out')); });
    expect(api.logout).toHaveBeenCalledWith('chan-1');
    expect(await screen.findByText('Signed out of Claude')).toBeTruthy();
    expect(screen.getByText('Sign in to Claude')).toBeTruthy();
  });

  it('stays on the question, saying why, when the CLI still reports a login', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    const stillIn = { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' };
    api.logout.mockResolvedValue({ success: false, status: stillIn, error: '`claude auth logout` reported success, but the workspace is still signed in' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByText('Sign the workspace out of Claude?');
    await act(async () => { fireEvent.click(screen.getByText('Sign out')); });
    expect(await screen.findByText(/still signed in/)).toBeTruthy();
    expect(screen.queryByText('Signed out of Claude')).toBeNull();
  });

  it('skips the question when there is no account to remove', async () => {
    install({ loggedIn: false });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText(/nothing to sign out of/)).toBeTruthy();
    expect(api.logout).not.toHaveBeenCalled();
    expect(screen.getByText('Sign in to Claude')).toBeTruthy();
  });

  it('offers signing out from the sign-in panel, and cancelling that returns to it', async () => {
    install({ loggedIn: true, email: 'me@example.com' });
    const onCancel = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(await screen.findByText('Sign out instead'));
    expect(await screen.findByText('Sign the workspace out of Claude?')).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    // Back to the panel the user opened, not out of it.
    expect(await screen.findByText('Switch the workspace to another Claude account')).toBeTruthy();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('never offers a sign-out on a session that could not authenticate — there is nothing working to end', async () => {
    install({ loggedIn: false });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    await screen.findByText('Sign in to Claude to start');
    expect(screen.queryByText('Sign out instead')).toBeNull();
  });

  it('offers another pooled Claude account with room instead of signing this one in again', async () => {
    install({ loggedIn: true, email: 'a@example.com' });
    const pooled = {
      accounts: [
        { id: 'acct_aaaaaaaaaaaaaaaa', email: 'a@example.com', active: true, health: 'needs_sign_in', windows: [] },
        { id: 'acct_bbbbbbbbbbbbbbbb', email: 'b@example.com', active: false, health: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', percent: 30, resetsAt: null }] },
      ],
      settings: { autoSwitch: true, thresholdPercent: 99 },
      lastSwitch: null,
      add: { phase: 'idle' },
      liveUnmanaged: null,
    };
    const activate = vi.fn().mockResolvedValue(pooled);
    (window as unknown as { server: Record<string, unknown> }).server.claudeAccounts = { get: vi.fn().mockResolvedValue(pooled), activate, onChanged: () => () => undefined };
    const onSignedIn = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={onSignedIn} />);
    const other = await screen.findByText('Use b@example.com instead');
    await act(async () => { fireEvent.click(other); });
    expect(activate).toHaveBeenCalledWith('acct_bbbbbbbbbbbbbbbb');
    // Switched: the chat restarts on it, re-sending what the old sign-in refused.
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
  });

  it('offers no switch to someone who may not see the accounts', async () => {
    install({ loggedIn: true, email: 'a@example.com' });
    (window as unknown as { server: Record<string, unknown> }).server.claudeAccounts = {
      get: vi.fn().mockRejectedValue(Object.assign(new Error('Permission denied'), { status: 403 })),
      onChanged: () => () => undefined,
    };
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Your Claude sign-in has expired')).toBeTruthy();
    await waitFor(() => expect((window as unknown as { server: { claudeAccounts: { get: ReturnType<typeof vi.fn> } } }).server.claudeAccounts.get).toHaveBeenCalled());
    expect(screen.queryByText(/^Use .* instead$/)).toBeNull();
  });
  it('offers the RunHQ pool, when it is on for the server, instead of a sign-in', async () => {
    install({ loggedIn: false });
    const snap = (runhq: unknown) => ({ accounts: [], settings: { autoSwitch: true, thresholdPercent: 99 }, lastSwitch: null, add: { phase: 'idle' }, liveUnmanaged: 'none', runhq });
    const addRunhq = vi.fn().mockResolvedValue(snap({ added: true, live: true, available: true, nextAvailableAt: null, declined: false }));
    (window as unknown as { server: Record<string, unknown> }).server.claudeAccounts = {
      get: vi.fn().mockResolvedValue(snap({ added: false, live: false, available: null, nextAvailableAt: null, declined: false })),
      addRunhq,
      onChanged: () => () => undefined,
    };
    const onSignedIn = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={onSignedIn} />);
    const offer = await screen.findByText('Use RunHQ pool instead');
    await act(async () => { fireEvent.click(offer); });
    expect(addRunhq).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
  });

  it('does not offer a RunHQ pool that has no room', async () => {
    install({ loggedIn: false });
    const get = vi.fn().mockResolvedValue({ accounts: [], settings: { autoSwitch: true, thresholdPercent: 99 }, lastSwitch: null, add: { phase: 'idle' }, liveUnmanaged: 'none', runhq: { added: true, live: false, available: false, nextAvailableAt: null, declined: false } });
    (window as unknown as { server: Record<string, unknown> }).server.claudeAccounts = { get, onChanged: () => () => undefined };
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    await screen.findByText('Sign in to Claude to start');
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByText('Use RunHQ pool instead')).toBeNull();
  });
});


describe('ClaudeLoginPanel — only the owner signs in (RunHQ Free)', () => {
  const OWNER_ONLY = 'Only the workspace\'s owner can sign in here.';
  beforeEach(async () => {
    cleanup();
    const { useServerStatusStore, useConnectionStore } = await import('@runhq/ui');
    useServerStatusStore.setState({ serverAi: null });
    useConnectionStore.setState({ isOwner: false });
  });

  it('a member is told the owner signs in, with no sign-in controls', async () => {
    const { useServerStatusStore } = await import('@runhq/ui');
    useServerStatusStore.setState({ serverAi: { provider: null, hostedAi: false, coderSignInOwnerOnly: true } });
    install({ loggedIn: false });
    const onCancel = vi.fn();
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} onCancel={onCancel} />);
    expect(await screen.findByText(OWNER_ONLY)).toBeTruthy();
    expect(screen.queryByText('Sign in to Claude')).toBeNull();
    fireEvent.click(screen.getByText('Back to the chat'));
    expect(onCancel).toHaveBeenCalled();
  });

  it('the owner gets the sign-in as before', async () => {
    const { useServerStatusStore, useConnectionStore } = await import('@runhq/ui');
    useServerStatusStore.setState({ serverAi: { provider: null, hostedAi: false, coderSignInOwnerOnly: true } });
    useConnectionStore.setState({ isOwner: true });
    install({ loggedIn: false });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Sign in to Claude')).toBeTruthy();
    expect(screen.queryByText(OWNER_ONLY)).toBeNull();
  });

  it('a 403 owner_sign_in_only from the server turns the panel into the same sentence', async () => {
    install({ loggedIn: false });
    api.loginStart.mockResolvedValue({ success: false, code: 'owner_sign_in_only', error: 'Only the owner of this workspace can sign its coders in or out.' });
    render(<ClaudeLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    const start = await screen.findByText('Sign in to Claude');
    await act(async () => { fireEvent.click(start); });
    expect(await screen.findByText(OWNER_ONLY)).toBeTruthy();
    expect(screen.queryByText('Sign in to Claude')).toBeNull();
  });
});
