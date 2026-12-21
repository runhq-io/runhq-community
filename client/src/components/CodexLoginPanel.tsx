/**
 * CodexLoginPanel — the workspace's Codex account, without a terminal.
 *
 * The Codex twin of ClaudeLoginPanel: shown in the chat when a Codex session
 * needs a sign-in, and on demand when the user types `/login` or `/logout`
 * into a Codex chat's composer. Same four situations (never signed in,
 * refused, switching, confined job — `signInReason`), same confirmation before
 * a sign-out, same rule that success is the CLI's own status and never the
 * fact that a request returned.
 *
 * The flow differs because Codex's does. The server drives
 * `codex login --device-auth`, which prints a link and a one-time code and
 * then waits for OpenAI to report the code approved — so this panel shows the
 * code to type on OpenAI's page and waits; there is nothing to paste back.
 * (Codex's default browser login redirects to the SERVER's localhost, which a
 * remote workspace's user cannot reach; the device code is the flow that
 * works from anywhere.) The other account type is an OpenAI API key, pasted
 * once and handed to `codex login --with-api-key` on stdin.
 *
 * The credential is `$CODEX_HOME/auth.json`: one per workspace, shared by
 * every Codex chat and terminal in it, which is why switching and signing out
 * say "the workspace".
 */
import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Bot, Check, Copy, ExternalLink, Loader2, LogOut, RotateCw } from 'lucide-react';
import {
  CODEX_LOGIN_METHODS,
  codexAccountLabel,
  codexLoginMethodInfo,
  codexSignInActionLabel,
  codexSignInExplanation,
  codexSignInHeadline,
  codexSignOutPrompt,
  isPlausibleApiKey,
  useCodexLogin,
  type AccountPanelIntent,
  type CoderLoginScope,
} from '@runhq/ui';

export interface CodexLoginPanelProps {
  /** Whose sign-in routes answer: a coder chat's channel, or the server (its coder agents). */
  scope: CoderLoginScope;
  /** What the failed turn said, for the small print. */
  detail?: string | null;
  /** What brought the panel up. Defaults to a failed turn. */
  intent?: AccountPanelIntent;
  /** The login is in place: re-attach and carry on. */
  onSignedIn: () => void;
  /** Leave without changing anything — only for a panel the user opened (see ClaudeLoginPanel). */
  onCancel?: () => void;
}

export const CodexLoginPanel: React.FC<CodexLoginPanelProps> = ({ scope, detail, intent = 'auth', onSignedIn, onCancel }) => {
  // The shared state machine (@runhq/ui useAccountLogin): it keeps asking
  // while the device code waits for approval on OpenAI's page.
  const account = useCodexLogin(scope, intent);
  const { status, login, busy, error, mode, setMode, signOutPhase, method, checked, signedOut, confirming, nothingToSignOutOf, reason, ownerOnly } = account;
  const { t } = useTranslation('plan');
  const [apiKey, setApiKey] = useState('');
  const [copied, setCopied] = useState(false);
  const setChosen = account.chooseMethod;

  const start = useCallback(async () => {
    await account.start(method === 'api-key' ? apiKey.trim() : undefined);
    // The key has done its job (or been refused): it does not stay on screen.
    if (method === 'api-key') setApiKey('');
  }, [account, method, apiKey]);

  const cancel = useCallback(async () => {
    await account.cancel();
    setCopied(false);
  }, [account]);

  const copyCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // No clipboard (an insecure origin, a denied permission): the code is on
      // screen in a selectable box, which is the whole fallback.
      setCopied(false);
    }
  }, []);

  const signOut = () => void account.signOut();

  const done = login.phase === 'done';
  const awaiting = login.phase === 'awaiting-approval' ? login : null;
  const explanation = codexSignInExplanation(reason, status);
  const flow = codexLoginMethodInfo(method);
  const prompt = codexSignOutPrompt(status);
  const leaveLabel = reason === 'switch' ? 'Keep the current account' : 'Back to the chat';
  const starting = busy || login.phase === 'starting';
  const canStart = method === 'chatgpt' || isPlausibleApiKey(apiKey);

  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-center px-6">
      {confirming ? <AlertTriangle className="w-10 h-10 text-amber-400 mb-3" /> : <Bot className="w-10 h-10 text-violet-400 mb-3" />}
      {!checked ? (
        <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Checking the sign-in…</div>
      ) : ownerOnly && !done ? (
        // Only the owner signs this workspace's coders in or out (see ClaudeLoginPanel).
        <>
          <h3 data-testid="owner-sign-in-only" className="text-base font-semibold text-white mb-4">{t('ownerSignInOnly')}</h3>
          <button type="button" onClick={onCancel ?? onSignedIn} className="px-4 py-2 rounded-md border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 text-sm">
            {leaveLabel}
          </button>
        </>
      ) : confirming ? (
        <>
          <h3 className="text-base font-semibold text-white mb-1">{prompt.headline}</h3>
          {prompt.account && <p className="text-xs text-violet-300 mb-4">{prompt.account}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => (mode === intent ? (onCancel ?? onSignedIn)() : setMode(intent))}
              disabled={signOutPhase === 'busy'}
              className="px-4 py-2 rounded-md border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-50 text-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={signOut}
              disabled={signOutPhase === 'busy'}
              className="flex items-center gap-2 px-4 py-2 rounded-md bg-red-300 hover:bg-red-200 disabled:opacity-50 text-slate-950 text-sm font-medium"
            >
              {signOutPhase === 'busy' ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogOut className="w-4 h-4" />}
              {prompt.confirmLabel}
            </button>
          </div>
          {error && <p className="mt-3 text-xs text-red-300 max-w-sm">{error}</p>}
        </>
      ) : done ? (
        <>
          <h3 className="text-base font-semibold text-white mb-1">Signed in{login.status.email ? ` as ${login.status.email}` : ''}</h3>
          {codexAccountLabel(login.status) && <p className="text-xs text-violet-300 mb-2">{codexAccountLabel(login.status)}</p>}
          <p className="text-sm text-slate-400 max-w-sm mb-4">Codex can use this workspace now.</p>
          <button type="button" onClick={onSignedIn} className="px-4 py-2 rounded-md bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium">
            Continue
          </button>
        </>
      ) : (
        <>
          <h3 className="text-base font-semibold text-white mb-1">{signedOut ? 'Signed out of Codex' : codexSignInHeadline(reason)}</h3>
          {signedOut ? (
            <p className="text-sm text-slate-400 max-w-sm mb-4">This workspace no longer has a Codex account. Sign in to use Codex here again.</p>
          ) : (
            <>
              {nothingToSignOutOf && <p className="text-sm text-slate-400 max-w-sm mb-1">This workspace was not signed in to Codex, so there was nothing to sign out of.</p>}
              {explanation && <p className="text-sm text-slate-400 max-w-sm mb-4">{explanation}</p>}
            </>
          )}
          {reason !== 'unavailable' && !awaiting && (
            <div className="w-full max-w-sm space-y-3">
              <div>
                <div role="radiogroup" aria-label="Account type" className="flex rounded-md border border-slate-700 bg-slate-800/60 p-0.5">
                  {CODEX_LOGIN_METHODS.map((m) => {
                    const selected = m.method === method;
                    return (
                      <button
                        key={m.method}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setChosen(m.method)}
                        disabled={starting}
                        className={`flex-1 px-2 py-1.5 rounded text-xs font-medium transition-colors ${selected ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-xs text-slate-500">{flow.description}</p>
              </div>
              {method === 'api-key' && (
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canStart && !starting) {
                      e.preventDefault();
                      void start();
                    }
                  }}
                  disabled={starting}
                  aria-label="OpenAI API key"
                  placeholder="sk-…"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-600 focus:outline-none focus-visible:ring-0 focus:border-violet-600 disabled:opacity-50"
                />
              )}
              <button
                type="button"
                onClick={() => void start()}
                disabled={starting || !canStart}
                className="mx-auto flex items-center gap-2 px-4 py-2 rounded-md bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-sm font-medium"
              >
                {starting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                {codexSignInActionLabel(reason, method)}
              </button>
            </div>
          )}
          {awaiting && (
            <div className="w-full max-w-sm text-left rounded-lg border border-slate-700 bg-slate-800/60 p-3 space-y-3">
              <div className="text-xs text-slate-300">
                <span className="font-semibold text-white">1.</span> Open the OpenAI sign-in page and sign in to your ChatGPT account.
              </div>
              <a
                href={awaiting.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-center gap-2 w-full px-3 py-2 rounded-md bg-slate-700 hover:bg-slate-600 text-white text-sm"
              >
                <ExternalLink className="w-4 h-4" /> Open the OpenAI sign-in page
              </a>
              <div className="text-xs text-slate-300">
                <span className="font-semibold text-white">2.</span> Enter this code there
                {awaiting.expiresAt ? <span className="text-slate-500"> — it expires at {new Date(awaiting.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span> : null}.
              </div>
              <div className="flex items-stretch gap-2">
                <output
                  aria-label="One-time code"
                  className="flex-1 min-w-0 select-all rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-center font-mono text-lg tracking-[0.2em] text-white"
                >
                  {awaiting.code}
                </output>
                <button
                  type="button"
                  onClick={() => void copyCode(awaiting.code)}
                  aria-label="Copy the code"
                  className="px-3 py-2 rounded-md border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-700"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                </button>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span className="flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Waiting for you to approve…</span>
                <span className="flex items-center gap-3">
                  <button type="button" onClick={() => { setCopied(false); void account.newCode(); }} disabled={busy} className="flex items-center gap-1 hover:text-slate-300 disabled:opacity-50">
                    <RotateCw className="w-3 h-3" /> New code
                  </button>
                  <button type="button" onClick={() => void cancel()} className="hover:text-slate-300">Cancel</button>
                </span>
              </div>
            </div>
          )}
          {login.phase === 'failed' && <p className="mt-3 text-xs text-red-300 max-w-sm">{login.error}</p>}
          {error && <p className="mt-3 text-xs text-red-300 max-w-sm">{error}</p>}
          {detail && !awaiting && (
            <p className="text-[11px] text-slate-600 font-mono max-w-sm mt-3 truncate" title={detail}>{detail}</p>
          )}
          {/* The way out — see ClaudeLoginPanel: a session that could not
              authenticate has no chat to go back to, so it offers the re-check. */}
          {reason !== 'unavailable' && !awaiting && (
            <div className="mt-3 flex items-center gap-3 text-xs">
              {onCancel ? (
                <button type="button" onClick={onCancel} className="text-slate-400 hover:text-white">{leaveLabel}</button>
              ) : (
                <button type="button" onClick={onSignedIn} className="flex items-center gap-1.5 text-slate-400 hover:text-white">
                  <RotateCw className="w-3.5 h-3.5" /> Already signed in? Try again
                </button>
              )}
              {status?.loggedIn && !signedOut && mode !== 'signout' && (
                <button type="button" onClick={() => setMode('signout')} className="flex items-center gap-1.5 text-slate-400 hover:text-white">
                  <LogOut className="w-3.5 h-3.5" /> Sign out instead
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default CodexLoginPanel;
