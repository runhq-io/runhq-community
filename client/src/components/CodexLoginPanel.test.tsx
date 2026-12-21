// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CodexLoginPanel } from './CodexLoginPanel';

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const SIGNED_OUT = { loggedIn: false, authMode: null, email: null, planType: null, apiKeyHint: null };
const CHATGPT = { loggedIn: true, authMode: 'chatgpt', email: 'me@example.com', planType: 'pro', apiKeyHint: null };
const API_KEY = { loggedIn: true, authMode: 'api_key', email: null, planType: null, apiKeyHint: 'sk-proj-***abcde' };

let api: { status: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; logout: ReturnType<typeof vi.fn> };

function install(status: typeof SIGNED_OUT | typeof CHATGPT | typeof API_KEY, opts: { unavailable?: boolean } = {}) {
  api = {
    status: vi.fn().mockResolvedValue(opts.unavailable ? { success: false, code: 'CLAUDE_CHAT_UNAVAILABLE', error: 'confined' } : { success: true, status, login: { phase: 'idle' } }),
    start: vi.fn().mockImplementation(async (_id: string, method: string) => (method === 'api-key'
      ? { success: true, login: { phase: 'done', status: API_KEY } }
      : { success: true, login: { phase: 'awaiting-approval', method: 'chatgpt', url: DEVICE_URL, code: '4OAU-UK68N', expiresAt: Date.now() + 15 * 60_000 } })),
    cancel: vi.fn().mockResolvedValue({ success: true, login: { phase: 'idle' } }),
    logout: vi.fn().mockResolvedValue({ success: true, status: SIGNED_OUT, login: { phase: 'idle' } }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode: { codexLogin: api } };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('CodexLoginPanel', () => {
  it('starts a ChatGPT device sign-in from a button and shows the link and the code to enter', async () => {
    install(SIGNED_OUT);
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Sign in to Codex to start')).toBeTruthy();
    expect(screen.queryByText(/codex login/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Sign in with ChatGPT')); });
    expect(api.start).toHaveBeenCalledWith('chan-1', 'chatgpt');
    const link = await screen.findByText('Open the OpenAI sign-in page');
    expect(link.closest('a')?.getAttribute('href')).toBe(DEVICE_URL);
    expect(link.closest('a')?.getAttribute('target')).toBe('_blank');
    expect(screen.getByLabelText('One-time code').textContent).toBe('4OAU-UK68N');
    // Nothing to paste back: approving on OpenAI's page is the sign-in.
    expect(screen.queryByLabelText('Sign-in code')).toBeNull();
    expect(screen.getByText(/Waiting for you to approve/)).toBeTruthy();
  });

  it('keeps asking while the code waits for approval, and hands back once the CLI reports the login', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    install(SIGNED_OUT);
    const onSignedIn = vi.fn();
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={onSignedIn} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { fireEvent.click(screen.getByText('Sign in with ChatGPT')); });
    api.status.mockResolvedValue({ success: true, status: CHATGPT, login: { phase: 'done', status: CHATGPT } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(screen.getByText('Signed in as me@example.com')).toBeTruthy();
    expect(screen.getByText('ChatGPT (Pro) · me@example.com')).toBeTruthy();
    fireEvent.click(screen.getByText('Continue'));
    expect(onSignedIn).toHaveBeenCalled();
  });

  it('cancels a code nobody approved and goes back to the choice', async () => {
    install(SIGNED_OUT);
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    const target = await screen.findByText('Sign in with ChatGPT');
    await act(async () => { fireEvent.click(target); });
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    expect(api.cancel).toHaveBeenCalledWith('chan-1');
    expect(screen.getByText('Sign in with ChatGPT')).toBeTruthy();
  });

  it('swaps a waiting code for a fresh one — a code issued before device sign-in was allowed stays refused', async () => {
    install(SIGNED_OUT);
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    const target = await screen.findByText('Sign in with ChatGPT');
    await act(async () => { fireEvent.click(target); });
    expect(screen.getByLabelText('One-time code').textContent).toBe('4OAU-UK68N');
    api.start.mockResolvedValueOnce({ success: true, login: { phase: 'awaiting-approval', method: 'chatgpt', url: DEVICE_URL, code: 'ZX9Q-PL42M', expiresAt: Date.now() + 15 * 60_000 } });
    await act(async () => { fireEvent.click(screen.getByText('New code')); });
    // The waiting code is dropped first: a start alone would hand it back unchanged.
    expect(api.cancel).toHaveBeenCalledWith('chan-1');
    expect(api.cancel.mock.invocationCallOrder[0]).toBeLessThan(api.start.mock.invocationCallOrder[1]);
    expect(api.start).toHaveBeenLastCalledWith('chan-1', 'chatgpt');
    expect(screen.getByLabelText('One-time code').textContent).toBe('ZX9Q-PL42M');
  });

  it('shows why a sign-in failed, in the CLI\'s words', async () => {
    install(SIGNED_OUT);
    api.start.mockResolvedValue({ success: false, login: { phase: 'failed', error: 'Error logging in with device code: device code expired' } });
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    const target = await screen.findByText('Sign in with ChatGPT');
    await act(async () => { fireEvent.click(target); });
    expect(screen.getAllByText('Error logging in with device code: device code expired')).toHaveLength(1);
  });

  it('offers an OpenAI API key as the other account type, and clears the key once it is used', async () => {
    install(SIGNED_OUT);
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'OpenAI API key' }));
    const button = screen.getByText('Use this API key').closest('button')!;
    expect(button.disabled).toBe(true);
    const input = screen.getByLabelText('OpenAI API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: '  sk-proj-secret-abcde  ' } });
    expect(button.disabled).toBe(false);
    await act(async () => { fireEvent.click(button); });
    expect(api.start).toHaveBeenCalledWith('chan-1', 'api-key', 'sk-proj-secret-abcde');
    expect(await screen.findByText('OpenAI API key sk-proj-***abcde')).toBeTruthy();
    expect(screen.queryByDisplayValue(/sk-proj-secret/)).toBeNull();
  });

  it('signs in again the way the workspace was signed in — an API key stays an API key', async () => {
    install(API_KEY);
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Codex no longer accepts this sign-in')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'OpenAI API key' }).getAttribute('aria-checked')).toBe('true');
  });

  it('reads as a switch when the user asked, naming the account being left', async () => {
    install(CHATGPT);
    const onCancel = vi.fn();
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} intent="switch" onSignedIn={vi.fn()} onCancel={onCancel} />);
    expect(await screen.findByText('Switch the workspace to another Codex account')).toBeTruthy();
    expect(screen.getByText(/ChatGPT \(Pro\) · me@example\.com/)).toBeTruthy();
    fireEvent.click(screen.getByText('Keep the current account'));
    expect(onCancel).toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
  });

  it('says why a confined job has no sign-in, and offers nothing', async () => {
    install(SIGNED_OUT, { unavailable: true });
    render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} onSignedIn={vi.fn()} />);
    expect(await screen.findByText('Codex chat is not available for this job')).toBeTruthy();
    expect(screen.queryByText('Sign in with ChatGPT')).toBeNull();
  });

  describe('signing out', () => {
    it('asks first, naming the account, and signs out on confirmation', async () => {
      install(CHATGPT);
      render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
      expect(await screen.findByText('Sign the workspace out of Codex?')).toBeTruthy();
      expect(screen.getByText('ChatGPT (Pro) · me@example.com')).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByText('Sign out')); });
      expect(api.logout).toHaveBeenCalledWith('chan-1');
      expect(screen.getByText('Signed out of Codex')).toBeTruthy();
      expect(screen.getByText('Sign in with ChatGPT')).toBeTruthy();
    });

    it('stays on the question, saying why, when the CLI still reports a login', async () => {
      install(CHATGPT);
      api.logout.mockResolvedValue({ success: false, status: CHATGPT, login: { phase: 'idle' }, error: '`codex logout` reported success, but the workspace is still signed in' });
      render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
      const target = await screen.findByText('Sign out');
      await act(async () => { fireEvent.click(target); });
      expect(screen.getByText(/still signed in/)).toBeTruthy();
      expect(screen.getByText('Sign the workspace out of Codex?')).toBeTruthy();
    });

    it('skips the question when there is no account to remove', async () => {
      install(SIGNED_OUT);
      render(<CodexLoginPanel scope={{ channelId: 'chan-1' }} intent="signout" onSignedIn={vi.fn()} onCancel={vi.fn()} />);
      expect(await screen.findByText(/nothing to sign out of/)).toBeTruthy();
      expect(api.logout).not.toHaveBeenCalled();
    });
  });
});
