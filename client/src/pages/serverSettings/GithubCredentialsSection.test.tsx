// @vitest-environment jsdom
/**
 * Server settings › GitHub (Community) over a fake workspace bridge: the
 * credential in use, saving a token (write-only), GitHub's refusal said
 * verbatim, and clearing the token after confirming.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { GitHubCredentialStatus } from '@runhq/server-protocol';
import { GithubCredentialsSection } from './GithubCredentialsSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}(${Object.entries(opts).map(([k, v]) => `${k}=${String(v)}`).join(',')})` : key,
  }),
}));

const status = (over: Partial<GitHubCredentialStatus> = {}): GitHubCredentialStatus => ({
  source: 'none',
  login: null,
  apiBaseUrl: 'https://api.github.com',
  gitHost: 'github.com',
  tokenSaved: false,
  savedAt: null,
  savedByUserId: null,
  ...over,
});

let api: Record<string, Mock<any[], any>>;

beforeEach(() => {
  api = {
    get: vi.fn().mockResolvedValue(status()),
    saveToken: vi.fn().mockResolvedValue(status({ source: 'pat', login: 'octocat', tokenSaved: true, savedAt: Date.UTC(2026, 11, 16) })),
    clearToken: vi.fn().mockResolvedValue(status({ source: 'gh-cli' })),
  };
  (window as unknown as { server: unknown }).server = { githubCredentials: api, connection: { onConnected: () => () => undefined } };
});

describe('GithubCredentialsSection', () => {
  it('saves a token and shows the account it is, never the token', async () => {
    render(<GithubCredentialsSection />);
    expect((await screen.findByTestId('github-source')).textContent).toBe('githubSource_none');
    const input = screen.getByLabelText('githubToken', { selector: 'input' }) as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: ' github_pat_abc ' } });
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(api.saveToken).toHaveBeenCalledWith({ token: 'github_pat_abc' }));
    expect((await screen.findByTestId('github-said')).textContent).toBe('githubSavedAs(login=octocat)');
    expect(screen.getByTestId('github-source').textContent).toBe('githubSource_pat');
    expect(screen.getByText('octocat')).toBeTruthy();
    expect(input.value).toBe('');
    expect(document.body.textContent).not.toContain('github_pat_abc');
  });

  it('sends the API base URL for GitHub Enterprise when given', async () => {
    render(<GithubCredentialsSection />);
    fireEvent.change(await screen.findByLabelText('githubToken', { selector: 'input' }), { target: { value: 't' } });
    fireEvent.change(screen.getByLabelText('githubApiBaseUrl'), { target: { value: 'https://ghe.example.com/api/v3' } });
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(api.saveToken).toHaveBeenCalledWith({ token: 't', apiBaseUrl: 'https://ghe.example.com/api/v3' }));
  });

  it('shows GitHub’s refusal as the server words it', async () => {
    api.saveToken.mockRejectedValue(Object.assign(new Error('GitHub rejected the token (401 Bad credentials)'), { status: 422 }));
    render(<GithubCredentialsSection />);
    fireEvent.change(await screen.findByLabelText('githubToken', { selector: 'input' }), { target: { value: 'bad' } });
    fireEvent.click(screen.getByText('save'));
    expect((await screen.findByRole('alert')).textContent).toBe('GitHub rejected the token (401 Bad credentials)');
  });

  it('clears a saved token only after confirming', async () => {
    api.get.mockResolvedValue(status({ source: 'pat', login: 'octocat', tokenSaved: true, savedAt: 1 }));
    render(<GithubCredentialsSection />);
    expect((await screen.findByTestId('github-token-state')).textContent).toBe('secretSet');
    fireEvent.click(screen.getByText('githubClearToken'));
    expect(api.clearToken).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'githubClearToken' }));
    await waitFor(() => expect(api.clearToken).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('github-source').textContent).toBe('githubSource_gh-cli'));
    expect(screen.getByTestId('github-token-state').textContent).toBe('secretNotSet');
  });
});
