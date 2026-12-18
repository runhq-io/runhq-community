/**
 * The sign-in state the chat surface shows, and the wording for each case.
 *
 * Mirrors `ClaudeLoginService` on the server (which drives `claude auth
 * login` in a pty). The states that actually occur, and how each is known:
 *
 *   - never signed in   → `claude auth status` says loggedIn: false
 *   - expired           → status says loggedIn: true, but a turn answered 401
 *   - switching account → status says loggedIn: true and the user typed `/login`
 *   - confined job      → the chat itself is refused (CLAUDE_CHAT_UNAVAILABLE)
 *
 * The last two share a status and differ only in who asked, which is why
 * `signInReason` takes that as an argument rather than guessing.
 *
 * This module also owns the commands the chat answers itself (`/login`,
 * `/logout`) and the wording for signing out — see `signOutPrompt`, and
 * why signing out needs a confirmation at all.
 */

/**
 * The one fact that makes signing in and out of Claude here not a personal act.
 *
 * The credential is a file in the workspace's single HOME (`~/.claude`), so
 * there is exactly one Claude account per workspace — shared by every person
 * with access to it and every coder running inside it. Anything that replaces
 * or removes that file must say so before it happens; a chat surface whose
 * whole audience is non-terminal users cannot leave that to be discovered.
 */
export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  subscriptionType: string | null;
  /** Where an API key came from, when one is in use — `/login managed key` after a Console sign-in. */
  apiKeySource: string | null;
  apiProvider: string | null;
}

/**
 * The two accounts `claude auth login` can bind (its `--claudeai` / `--console`
 * flags): a Claude plan, or an Anthropic Console account billed per API usage.
 */
export type ClaudeLoginMethod = 'claudeai' | 'console';

export interface ClaudeLoginMethodInfo {
  method: ClaudeLoginMethod;
  label: string;
  /** One line, for someone who does not know the difference. */
  description: string;
  /** Where the link opens, named so the user recognises the page. */
  site: string;
}

export const CLAUDE_LOGIN_METHODS: readonly ClaudeLoginMethodInfo[] = [
  { method: 'claudeai', label: 'Claude subscription', description: 'A Claude Pro, Max, Team or Enterprise plan. Usage comes out of the plan.', site: 'Claude' },
  { method: 'console', label: 'Anthropic Console', description: 'An API account. Usage is billed per token to the Console organization.', site: 'Anthropic Console' },
];

export function loginMethodInfo(method: ClaudeLoginMethod): ClaudeLoginMethodInfo {
  return CLAUDE_LOGIN_METHODS.find((m) => m.method === method) ?? CLAUDE_LOGIN_METHODS[0];
}

export type ClaudeLoginPhase =
  | { phase: 'idle' }
  | { phase: 'starting'; method: ClaudeLoginMethod }
  | { phase: 'awaiting-code'; method: ClaudeLoginMethod; url: string; error: string | null }
  | { phase: 'verifying'; method: ClaudeLoginMethod; url: string }
  | { phase: 'done'; status: ClaudeAuthStatus }
  | { phase: 'failed'; error: string };

/**
 * Which account the workspace is on, from `claude auth status`. The CLI
 * (2.1.266) reports a Console sign-in as `authMethod: "claude.ai"` too — what
 * distinguishes it is `apiKeySource: "/login managed key"`; a plain
 * `ANTHROPIC_API_KEY` in the environment shows as `authMethod: "api_key"`.
 */
export type ClaudeAccountKind = 'subscription' | 'console' | 'api_key' | 'other' | 'none';

export function accountKind(status: ClaudeAuthStatus | null): ClaudeAccountKind {
  if (!status || !status.loggedIn) return 'none';
  if (status.apiKeySource === '/login managed key') return 'console';
  if (status.authMethod === 'claude.ai') return 'subscription';
  if (status.authMethod === 'api_key' || status.authMethod === 'api_key_helper') return 'api_key';
  return 'other';
}

/** Which sign-in flow re-creates the account the workspace is on — the sensible default for "Sign in again". */
export function loginMethodFor(status: ClaudeAuthStatus | null): ClaudeLoginMethod {
  return accountKind(status) === 'console' ? 'console' : 'claudeai';
}

/** "Claude subscription (Max) · me@example.com" — what the workspace is signed in as, for a person who cares which bill it lands on. */
export function accountLabel(status: ClaudeAuthStatus | null): string | null {
  const kind = accountKind(status);
  if (kind === 'none' || !status) return null;
  const who = status.email ? ` · ${status.email}` : '';
  switch (kind) {
    case 'subscription':
      return `Claude subscription${status.subscriptionType ? ` (${capitalize(status.subscriptionType)})` : ''}${who}`;
    case 'console':
      return `Anthropic Console — API usage billing${who}`;
    case 'api_key':
      return `API key${status.apiKeySource ? ` from ${status.apiKeySource}` : ''}`;
    case 'other':
      return `Signed in via ${status.authMethod ?? 'an unknown method'}`;
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type ClaudeSignInReason = 'never' | 'expired' | 'switch' | 'unavailable';

/**
 * Which situation the sign-in panel is in.
 *
 * `requested` is the difference between the two logged-in cases, and it cannot
 * be read off the status: the CLI reports an expired credential as
 * `loggedIn: true` either way. The panel is reached by two roads — a turn that
 * answered 401 (the credential stopped working: `expired`) and a user typing
 * `/login` while the workspace is perfectly signed in (they want a *different*
 * account: `switch`). Calling the second one "expired" would tell the user
 * something false about their own account.
 */
export function signInReason<S extends { loggedIn: boolean }>(status: S | null, unavailable: boolean, requested = false): ClaudeSignInReason {
  if (unavailable) return 'unavailable';
  if (status && status.loggedIn) return requested ? 'switch' : 'expired';
  return 'never';
}

export function signInHeadline(reason: ClaudeSignInReason): string {
  switch (reason) {
    case 'never':
      return 'Sign in to Claude to start';
    case 'expired':
      return 'Your Claude sign-in has expired';
    case 'switch':
      return 'Switch the workspace to another Claude account';
    case 'unavailable':
      return 'Claude Code chat is not available for this job';
  }
}

/** The label on the button that starts the flow — what the user is about to do, not what the panel is. */
export function signInActionLabel(reason: ClaudeSignInReason): string {
  switch (reason) {
    case 'expired':
      return 'Sign in again';
    case 'switch':
      return 'Switch account';
    default:
      return 'Sign in to Claude';
  }
}

/**
 * The line under the headline, or null when the headline already says it.
 *
 * `never` has none on purpose: "Sign in to Claude to start" plus the two
 * labelled sign-in methods is the whole story, and a paragraph explaining that
 * a workspace which is not signed in is not signed in is noise on a phone.
 */
export function signInExplanation(reason: ClaudeSignInReason, status: ClaudeAuthStatus | null): string | null {
  switch (reason) {
    case 'never':
      return null;
    case 'expired': {
      const account = accountLabel(status);
      return `Claude no longer accepts the sign-in${account ? ` (${account})` : ''}. Sign in again to continue — the conversation is kept.`;
    }
    case 'switch': {
      const account = accountLabel(status);
      return `Signing in with another account replaces the one this workspace uses${account ? ` (${account})` : ''}.`;
    }
    case 'unavailable':
      return 'This job runs confined, and the chat would run outside that sandbox. Use the job\'s terminal instead.';
  }
}

/**
 * Is this composer input the user asking to sign in?
 *
 * The CLI's own advice when unauthenticated is "Please run /login" — and
 * `/login` is a TUI command the stream-json session rejects outright with
 * "/login isn't available in this environment". A user who types it wants the
 * sign-in flow, so the chat opens the panel instead of forwarding a message
 * that can only fail. Any trailing words (`/login --console`) still count.
 */
export function isSignInCommand(text: string): boolean {
  return /^\/login(\s|$)/i.test(text.trim());
}

/**
 * Is this composer input the user asking to sign the workspace out?
 *
 * `/logout` is a TUI command the stream-json session rejects the same way it
 * rejects `/login`, so the chat has to answer it itself. Matched exactly as
 * narrowly: a message that merely mentions logging out is a message.
 */
export function isSignOutCommand(text: string): boolean {
  return /^\/logout(\s|$)/i.test(text.trim());
}

/**
 * What the sign-out confirmation has to say before it happens.
 *
 * `claude auth logout` is instant, silent and unprompted (verified on 2.1.266:
 * no TTY needed, no question asked, exit 0, `~/.claude/.credentials.json`
 * gone). The confirmation therefore has to be *ours* — and it has to name the
 * consequence, because the word the user typed sounds personal and the effect
 * is not.
 */
export interface ClaudeSignOutPrompt {
  headline: string;
  /** The account about to be removed, or null when the workspace has none. */
  account: string | null;
  /** Why this is not just about the person typing it. */
  consequence: string | null;
  confirmLabel: string;
}

export function signOutPrompt(status: ClaudeAuthStatus | null): ClaudeSignOutPrompt {
  const account = accountLabel(status);
  return {
    headline: 'Sign the workspace out of Claude?',
    account,
    // No explanatory paragraph: the headline already says WORKSPACE, and the
    // account line names what is being removed. A five-line warning above two
    // buttons is the clutter this surface keeps being told to shed.
    consequence: null,
    confirmLabel: 'Sign out',
  };
}

/** What the panel says once the workspace really is signed out (its own status re-asked). */
export function signedOutHeadline(): string {
  return 'Signed out of Claude';
}

/**
 * The commands this chat answers itself instead of forwarding to the CLI.
 *
 * They exist because the stream-json session rejects the TUI's slash commands
 * outright, and the people using this surface have no terminal to fall back
 * to. Kept as data so the composer can hint at them without a standing list
 * on screen — see `matchChatCommands`.
 */
export interface ClaudeChatCommand {
  command: string;
  summary: string;
  /** Whether a whole composer input is this command. */
  matches: (text: string) => boolean;
}

export const CLAUDE_CHAT_COMMANDS: readonly ClaudeChatCommand[] = [
  { command: '/login', summary: 'Sign in to Claude, or switch to another account', matches: isSignInCommand },
  { command: '/logout', summary: 'Sign the whole workspace out of Claude', matches: isSignOutCommand },
];

/**
 * The same two commands on a Codex chat. Codex's `exec` has no slash commands
 * of its own to reach, so the chat answers them exactly as it does for Claude
 * — with the Codex sign-in panel.
 */
export const CODEX_CHAT_COMMANDS: readonly ClaudeChatCommand[] = [
  { command: '/login', summary: 'Sign in to Codex, or switch to another account', matches: isSignInCommand },
  { command: '/logout', summary: 'Sign the whole workspace out of Codex', matches: isSignOutCommand },
];

/**
 * The commands to hint at for what is typed so far — and nothing at all until
 * a command is being typed.
 *
 * The risk on this surface is clutter, so the hint appears
 * only while the input is a bare, unfinished slash word (`/`, `/lo`,
 * `/logout`) and disappears the moment the input becomes anything else — an
 * ordinary message, or a command with arguments already typed after it.
 * `coder` picks whose account the hints name.
 */
export function matchChatCommands(text: string, coder: 'claude' | 'codex' = 'claude'): readonly ClaudeChatCommand[] {
  const typed = text.trimStart().toLowerCase();
  if (!/^\/[a-z]*$/.test(typed)) return [];
  return (coder === 'codex' ? CODEX_CHAT_COMMANDS : CLAUDE_CHAT_COMMANDS).filter((c) => c.command.startsWith(typed));
}
