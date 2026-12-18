/**
 * The Codex sign-in state the chat surface shows, and the wording for each
 * case — the Codex half of `./login` (which covers Claude).
 *
 * Mirrors `CodexLoginService` on the server. The situations are the same four
 * as Claude's, known the same way (see `signInReason`): never signed in,
 * expired (status says signed in, a turn was refused), switching account
 * (signed in, the user typed `/login`), and a confined job (no chat at all).
 *
 * What differs is the flow. Codex's ChatGPT sign-in is a DEVICE CODE: the
 * panel shows a link and a one-time code, the user types the code on OpenAI's
 * page and approves, and the CLI finishes on its own — nothing comes back to
 * paste. The other account type is an OpenAI API key, pasted once.
 *
 * The credential is `$CODEX_HOME/auth.json` — one per workspace, shared by
 * every Codex chat and terminal in it — so, as with Claude, signing in or out
 * is not a personal act, and the panel says so before it happens.
 */

export type CodexAuthMode = 'chatgpt' | 'api_key' | 'other';

export interface CodexAuthStatus {
  loggedIn: boolean;
  authMode: CodexAuthMode | null;
  /** The ChatGPT account's email, when the CLI holds a ChatGPT login. */
  email: string | null;
  /** The ChatGPT plan (`plus`, `pro`, `team`, …). */
  planType: string | null;
  /** The CLI's masked rendering of an API key in use, e.g. `sk-proj-***abcde`. */
  apiKeyHint: string | null;
}

/** The two accounts Codex can bind: a ChatGPT plan (device code) or an OpenAI API key. */
export type CodexLoginMethod = 'chatgpt' | 'api-key';

export interface CodexLoginMethodInfo {
  method: CodexLoginMethod;
  label: string;
  /** One line, for someone who does not know the difference. */
  description: string;
}

export const CODEX_LOGIN_METHODS: readonly CodexLoginMethodInfo[] = [
  { method: 'chatgpt', label: 'ChatGPT account', description: 'A ChatGPT Plus, Pro, Business, Edu or Enterprise plan. Usage comes out of the plan.' },
  { method: 'api-key', label: 'OpenAI API key', description: 'Usage is billed per token to the OpenAI Platform organization the key belongs to.' },
];

export function codexLoginMethodInfo(method: CodexLoginMethod): CodexLoginMethodInfo {
  return CODEX_LOGIN_METHODS.find((m) => m.method === method) ?? CODEX_LOGIN_METHODS[0];
}

export type CodexLoginPhase =
  | { phase: 'idle' }
  | { phase: 'starting'; method: CodexLoginMethod }
  | { phase: 'awaiting-approval'; method: 'chatgpt'; url: string; code: string; expiresAt: number | null }
  | { phase: 'done'; status: CodexAuthStatus }
  | { phase: 'failed'; error: string };

/** Which sign-in re-creates the account the workspace is on — the sensible default for "Sign in again". */
export function codexLoginMethodFor(status: CodexAuthStatus | null): CodexLoginMethod {
  return status?.loggedIn && status.authMode === 'api_key' ? 'api-key' : 'chatgpt';
}

/** "ChatGPT (Pro) · me@example.com" — what the workspace is signed in to Codex as. */
export function codexAccountLabel(status: CodexAuthStatus | null): string | null {
  if (!status || !status.loggedIn) return null;
  switch (status.authMode) {
    case 'chatgpt':
      return `ChatGPT${status.planType ? ` (${capitalize(status.planType)})` : ''}${status.email ? ` · ${status.email}` : ''}`;
    case 'api_key':
      return `OpenAI API key${status.apiKeyHint ? ` ${status.apiKeyHint}` : ''}`;
    default:
      return 'Signed in to Codex';
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type CodexSignInReason = 'never' | 'expired' | 'switch' | 'unavailable';

export function codexSignInHeadline(reason: CodexSignInReason): string {
  switch (reason) {
    case 'never':
      return 'Sign in to Codex to start';
    case 'expired':
      return 'Codex no longer accepts this sign-in';
    case 'switch':
      return 'Switch the workspace to another Codex account';
    case 'unavailable':
      return 'Codex chat is not available for this job';
  }
}

/** The label on the button that starts the flow — what the user is about to do. */
export function codexSignInActionLabel(reason: CodexSignInReason, method: CodexLoginMethod): string {
  if (reason === 'switch') return 'Switch account';
  if (reason === 'expired') return 'Sign in again';
  return method === 'api-key' ? 'Use this API key' : 'Sign in with ChatGPT';
}

/** The line under the headline, or null when the headline already says it (see `signInExplanation`). */
export function codexSignInExplanation(reason: CodexSignInReason, status: CodexAuthStatus | null): string | null {
  const account = codexAccountLabel(status);
  switch (reason) {
    case 'never':
      return null;
    case 'expired':
      return `Codex refused the workspace's sign-in${account ? ` (${account})` : ''}. Sign in again to continue — the conversation is kept.`;
    case 'switch':
      return `Signing in with another account replaces the one this workspace uses${account ? ` (${account})` : ''}.`;
    case 'unavailable':
      return 'This job runs confined, and the chat would run outside that sandbox. Use the job\'s terminal instead.';
  }
}

/** What the sign-out confirmation says — see `signOutPrompt` for why there is one at all. */
export function codexSignOutPrompt(status: CodexAuthStatus | null): { headline: string; account: string | null; confirmLabel: string } {
  return { headline: 'Sign the workspace out of Codex?', account: codexAccountLabel(status), confirmLabel: 'Sign out' };
}

/** Is this a plausible OpenAI API key, as far as the panel can tell before the CLI does? One token, no spaces. */
export function isPlausibleApiKey(text: string): boolean {
  return /^\S{8,512}$/.test(text.trim());
}
