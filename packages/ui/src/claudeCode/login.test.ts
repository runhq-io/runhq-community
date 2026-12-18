import { describe, it, expect } from 'vitest';
import { accountKind, accountLabel, loginMethodFor, signInActionLabel, signInExplanation, signInHeadline, signInReason, signOutPrompt, signedOutHeadline, matchChatCommands, CLAUDE_CHAT_COMMANDS, CLAUDE_LOGIN_METHODS, isSignInCommand, isSignOutCommand } from './login';

describe('sign-in reason', () => {
  it('tells never-signed-in from expired from unavailable', () => {
    expect(signInReason(null, false)).toBe('never');
    expect(signInReason({ loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' }, false)).toBe('never');
    // The CLI still says logged in; the 401 that brought us here says otherwise.
    expect(signInReason({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' }, false)).toBe('expired');
    expect(signInReason({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' }, true)).toBe('unavailable');
  });
  it('words each case for someone who has never used a terminal', () => {
    expect(signInHeadline('never')).toMatch(/Sign in/);
    expect(signInExplanation('expired', { loggedIn: true, authMethod: 'claude.ai', email: 'a@b', subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' })).toContain('a@b');
    expect(signInExplanation('unavailable', null)).toMatch(/confined/);
    // `never` has no subtext at all — the headline and the two labelled
    // methods say everything, and a paragraph restating them is noise.
    expect(signInExplanation('never', null)).toBeNull();
    // Whatever is shown must never tell the user to go type something.
    for (const r of ['expired', 'unavailable'] as const) expect(signInExplanation(r, null) ?? '').not.toMatch(/setup-token|terminal_run|\/login|\$ /);
  });
});

describe('which account the workspace is on', () => {
  const base = { loggedIn: true, authMethod: 'claude.ai', email: 'a@b', subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' };
  it('tells a Claude plan from a Console account by apiKeySource, since the CLI calls both "claude.ai"', () => {
    expect(accountKind({ ...base, subscriptionType: 'max' })).toBe('subscription');
    expect(accountKind({ ...base, apiKeySource: '/login managed key' })).toBe('console');
    expect(accountKind({ ...base, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY', email: null })).toBe('api_key');
    expect(accountKind({ ...base, authMethod: 'oauth_token', email: null })).toBe('other');
    expect(accountKind({ ...base, loggedIn: false })).toBe('none');
    expect(accountKind(null)).toBe('none');
  });
  it('labels the account so the bill it lands on is obvious', () => {
    expect(accountLabel({ ...base, subscriptionType: 'max' })).toBe('Claude subscription (Max) · a@b');
    expect(accountLabel({ ...base, apiKeySource: '/login managed key' })).toBe('Anthropic Console — API usage billing · a@b');
    expect(accountLabel({ ...base, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY', email: null })).toBe('API key from ANTHROPIC_API_KEY');
    expect(accountLabel(null)).toBeNull();
    expect(signInExplanation('expired', { ...base, apiKeySource: '/login managed key' })).toContain('Anthropic Console');
  });
  it('signs in again the way the workspace was signed in', () => {
    expect(loginMethodFor({ ...base, apiKeySource: '/login managed key' })).toBe('console');
    expect(loginMethodFor({ ...base, subscriptionType: 'pro' })).toBe('claudeai');
    expect(loginMethodFor(null)).toBe('claudeai');
  });
  it('describes both choices without assuming the reader knows what an API is billed as', () => {
    expect(CLAUDE_LOGIN_METHODS.map((m) => m.method)).toEqual(['claudeai', 'console']);
    for (const m of CLAUDE_LOGIN_METHODS) expect(m.description).toMatch(/plan|billed/);
  });
});

describe('typing /login', () => {
  it('is treated as asking to sign in, not as a message', () => {
    // The CLI told the user to "run /login"; the stream-json session then
    // answers "/login isn't available in this environment". Opening the panel
    // is the only reading of that input that helps.
    expect(isSignInCommand('/login')).toBe(true);
    expect(isSignInCommand('  /login  ')).toBe(true);
    expect(isSignInCommand('/LOGIN')).toBe(true);
    expect(isSignInCommand('/login --console')).toBe(true);
  });

  it('leaves ordinary messages alone', () => {
    expect(isSignInCommand('how do I login to the box?')).toBe(false);
    expect(isSignInCommand('/loginfoo')).toBe(false);
    expect(isSignInCommand('')).toBe(false);
  });
});

const SIGNED_IN = { loggedIn: true, authMethod: 'claude.ai', email: 'me@example.com', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' };
const SIGNED_OUT = { loggedIn: false, authMethod: 'none', email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' };

describe('asking to sign in while already signed in', () => {
  it('is a switch, not an expiry — the same status, a different question', () => {
    // Nothing 401'd. Calling this "expired" would tell the user something
    // false about an account that works.
    expect(signInReason(SIGNED_IN, false, true)).toBe('switch');
    expect(signInReason(SIGNED_IN, false, false)).toBe('expired');
    // Asking to sign in when there is nothing to switch away from is just a sign-in.
    expect(signInReason(SIGNED_OUT, false, true)).toBe('never');
    expect(signInReason(null, false, true)).toBe('never');
    // A confined job still has no chat to sign in for, whoever asked.
    expect(signInReason(SIGNED_IN, true, true)).toBe('unavailable');
  });

  it('names the account being left and says the replacement is workspace-wide', () => {
    expect(signInHeadline('switch')).toMatch(/Switch/);
    const explanation = signInExplanation('switch', SIGNED_IN) ?? '';
    // Names the account being replaced and says it is the workspace's, without
    // a paragraph about it — the headline already says "the workspace".
    expect(explanation).toContain('me@example.com');
    expect(explanation).toMatch(/replaces/);
    expect(explanation).toMatch(/workspace/);
    expect(explanation).not.toMatch(/expired|no longer accepts/);
  });

  it('labels the button as what it does', () => {
    expect(signInActionLabel('switch')).toBe('Switch account');
    expect(signInActionLabel('expired')).toBe('Sign in again');
    expect(signInActionLabel('never')).toBe('Sign in to Claude');
  });
});

describe('typing /logout', () => {
  it('is treated as asking to sign the workspace out', () => {
    expect(isSignOutCommand('/logout')).toBe(true);
    expect(isSignOutCommand('  /logout  ')).toBe(true);
    expect(isSignOutCommand('/LOGOUT')).toBe(true);
    expect(isSignOutCommand('/logout now')).toBe(true);
  });

  it('leaves ordinary messages alone', () => {
    expect(isSignOutCommand('how do I logout?')).toBe(false);
    expect(isSignOutCommand('logout')).toBe(false);
    expect(isSignOutCommand('/logoutfoo')).toBe(false);
    expect(isSignOutCommand('please run /logout for me')).toBe(false);
    expect(isSignOutCommand('')).toBe(false);
  });

  it('is confirmed with the consequence named, because the CLI names nothing', () => {
    // `claude auth logout` asks nothing and takes under a second; this text is
    // the only warning that exists.
    const prompt = signOutPrompt(SIGNED_IN);
    // The card carries the headline, the account being removed, and two
    // buttons — no explanatory paragraph. The headline is where "workspace"
    // is said; a five-line warning above the buttons was the clutter.
    expect(prompt.headline).toMatch(/workspace/i);
    expect(prompt.account).toBe('Claude subscription (Max) · me@example.com');
    expect(prompt.consequence).toBeNull();
    expect(prompt.confirmLabel).toBe('Sign out');
    // Nothing to name when there is no account.
    expect(signOutPrompt(SIGNED_OUT).account).toBeNull();
    expect(signedOutHeadline()).toMatch(/Signed out/);
  });
});

describe('command hints', () => {
  it('appear only while a slash word is being typed', () => {
    expect(matchChatCommands('/').map((c) => c.command)).toEqual(['/login', '/logout']);
    expect(matchChatCommands('/lo').map((c) => c.command)).toEqual(['/login', '/logout']);
    expect(matchChatCommands('/logi').map((c) => c.command)).toEqual(['/login']);
    expect(matchChatCommands('/LOGOUT').map((c) => c.command)).toEqual(['/logout']);
  });

  it('show nothing for a message, an unknown command, or a command already typed out', () => {
    expect(matchChatCommands('')).toEqual([]);
    expect(matchChatCommands('how do I login?')).toEqual([]);
    expect(matchChatCommands('/deploy')).toEqual([]);
    // Arguments have started: the user is past needing the list.
    expect(matchChatCommands('/login --console')).toEqual([]);
    expect(matchChatCommands('fix /login')).toEqual([]);
  });

  it('each hint runs the command it prints', () => {
    for (const c of CLAUDE_CHAT_COMMANDS) expect(c.matches(c.command)).toBe(true);
    expect(CLAUDE_CHAT_COMMANDS.find((c) => c.command === '/logout')?.summary).toMatch(/whole workspace/);
  });

  it('name the coder whose account they act on', () => {
    expect(matchChatCommands('/login').map((c) => c.summary)).toEqual(['Sign in to Claude, or switch to another account']);
    expect(matchChatCommands('/login', 'codex').map((c) => c.summary)).toEqual(['Sign in to Codex, or switch to another account']);
    expect(matchChatCommands('/logo', 'codex').map((c) => c.summary)).toEqual(['Sign the whole workspace out of Codex']);
  });
});
