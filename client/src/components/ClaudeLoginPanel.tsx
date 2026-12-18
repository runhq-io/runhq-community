/**
 * ClaudeLoginPanel — the workspace's Claude account, without a terminal.
 *
 * Shown in the chat when a session needs a sign-in, and on demand when the
 * user types `/login` or `/logout` into the composer (the stream-json session
 * rejects both, so the chat answers them itself). The server drives
 * `claude auth login` in a pty and `claude auth logout` as a plain command;
 * this panel shows the link, pastes the code back, and asks before signing
 * out. Which situation it is in comes from @runhq/ui claudeCode/login:
 *
 *   never signed in   — the workspace has no Claude account yet
 *   expired           — it had one; Claude stopped accepting it (a 401)
 *   switch            — it has a working one and the user asked for another
 *   unavailable       — the server refuses this channel a chat (an untrusted job
 *                       on a server that cannot confine it)
 *
 * Before a sign-in the user picks which account it binds — a Claude plan
 * (`--claudeai`) or an Anthropic Console account billed per API usage
 * (`--console`); one choice, not a wizard. The account the workspace ends up
 * on is named afterwards, since the two land on different bills.
 *
 * ## Why signing out asks first
 *
 * The credential is a file in the workspace's one HOME, so there is a single
 * Claude account per workspace — shared by everyone with access to it and
 * every coder running inside it. `claude auth logout` asks nothing and takes
 * under a second (probed on 2.1.266), so the only place that consequence can
 * be stated is here, before the request goes out. Switching accounts replaces
 * the same shared file, so it says so too.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowRightLeft, Bot, ExternalLink, Loader2, LogOut, RotateCw } from 'lucide-react';
import {
  CLAUDE_LOGIN_METHODS,
  accountLabel,
  loginMethodInfo,
  signInActionLabel,
  signInExplanation,
  signInHeadline,
  signOutPrompt,
  signedOutHeadline,
  useClaudeLogin,
  useClaudeAccounts,
  accountWithRoom,
  runhqPoolOffer,
  type AccountPanelIntent,
  type CoderLoginScope,
} from '@runhq/ui';

/** Why the panel is up: the chat could not authenticate, or the user asked for it. */
export type ClaudeAuthPanelIntent = AccountPanelIntent;

export interface ClaudeLoginPanelProps {
  /**
   * Whose sign-in routes answer: a coder chat's channel (the workspace whose
   * login this is), or the server — for the server's coder agents.
   */
  scope: CoderLoginScope;
  /** What the failed turn said, for the small print. */
  detail?: string | null;
  /** What brought the panel up. Defaults to a failed turn. */
  intent?: ClaudeAuthPanelIntent;
  /** The login is in place: re-attach and carry on. */
  onSignedIn: () => void;
  /**
   * Leave the panel without changing anything — only meaningful when the user
   * opened it themselves. A session that cannot authenticate has nothing to go
   * back to, so the chat passes nothing and no way out is drawn.
   */
  onCancel?: () => void;
}

export const ClaudeLoginPanel: React.FC<ClaudeLoginPanelProps> = ({ scope, detail, intent = 'auth', onSignedIn, onCancel }) => {
  // The state machine — status, flow, polling, sign-out — is shared with the
  // Codex panel and the mobile one (@runhq/ui useAccountLogin); this is the
  // rendering of it.
  const account = useClaudeLogin(scope, intent);
  // The workspace's other Claude accounts (Server settings › Claude accounts),
  // as far as the viewer may see them — one with room is offered instead.
  const pool = useClaudeAccounts();
  const switchTo = pool.status.kind === 'ready' && pool.snapshot ? accountWithRoom(pool.snapshot) : null;
  const switchToOtherAccount = async (accountId: string) => {
    if (await pool.activate(accountId)) onSignedIn();
  };
  // The RunHQ pool, when it is on for this server: no sign-in at all.
  const runhqOffer = pool.status.kind === 'ready' && pool.snapshot ? runhqPoolOffer(pool.snapshot) : null;
  const useRunhqPool = async () => {
    if (await (runhqOffer === 'use' ? pool.activateRunhq() : pool.addRunhq())) onSignedIn();
  };
  const { status, login, busy, error, mode, setMode, signOutPhase, method, checked, ownerOnly } = account;
  const { t } = useTranslation('plan');
  const [code, setCode] = useState('');

  const submit = async () => {
    if (await account.submitCode(code)) setCode('');
  };
  const cancel = async () => {
    await account.cancel();
    setCode('');
  };
  const signOut = () => void account.signOut();
  const start = () => void account.start();
  const setChosen = account.chooseMethod;

  const done = login.phase === 'done';
  const awaiting = login.phase === 'awaiting-code' || login.phase === 'verifying';
  const url = login.phase === 'awaiting-code' || login.phase === 'verifying' ? login.url : null;
  const { signedOut, confirming, nothingToSignOutOf, reason } = account;
  // The flow under way names its own account type; before one starts, the choice does.
  const flow = loginMethodInfo(login.phase === 'starting' || awaiting ? login.method : method);
  const signedInAs = done ? accountLabel(login.status) : null;
  const prompt = signOutPrompt(status);
  const leaveLabel = reason === 'switch' ? 'Keep the current account' : 'Back to the chat';

  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-center px-6">
      {confirming ? <AlertTriangle className="w-10 h-10 text-amber-400 mb-3" /> : <Bot className="w-10 h-10 text-violet-400 mb-3" />}
      {!checked ? (
        <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Checking the sign-in…</div>
      ) : ownerOnly && !done ? (
        // On a workspace whose AI runs on the owner's own sign-in, nobody else
        // signs its coders in or out: the server refuses, so nothing is offered.
        <>
          <h3 data-testid="owner-sign-in-only" className="text-base font-semibold text-white mb-4">{t('ownerSignInOnly')}</h3>
          <button type="button" onClick={onCancel ?? onSignedIn} className="px-4 py-2 rounded-md border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 text-sm">
            {leaveLabel}
          </button>
        </>
      ) : confirming ? (
        <>
          <h3 className="text-base font-semibold text-white mb-1">{prompt.headline}</h3>
          {prompt.account && <p className="text-xs text-violet-300 mb-2">{prompt.account}</p>}
          {/* The whole reason this step exists: the word the user typed sounds
              personal, and the effect is not. */}
          {prompt.consequence && (
            <p className="text-sm text-amber-200/90 max-w-sm mb-4">{prompt.consequence}</p>
          )}
          <div className="flex items-center gap-2">
            {/* Cancelling a sign-out reached from inside the panel ("Sign out
                instead") goes back to the panel, not out of it — the user is
                done with the question, not with the screen they opened. */}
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
          {signedInAs && <p className="text-xs text-violet-300 mb-2">{signedInAs}</p>}
          <p className="text-sm text-slate-400 max-w-sm mb-4">Claude Code can use this workspace now.</p>
          <button type="button" onClick={onSignedIn} className="px-4 py-2 rounded-md bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium">
            Continue
          </button>
        </>
      ) : (
        <>
          <h3 className="text-base font-semibold text-white mb-1">{signedOut ? signedOutHeadline() : signInHeadline(reason)}</h3>
          {signedOut ? (
            <p className="text-sm text-slate-400 max-w-sm mb-4">
              This workspace no longer has a Claude account. Sign in to use Claude Code here again.
            </p>
          ) : (
            <>
              {nothingToSignOutOf && <p className="text-sm text-slate-400 max-w-sm mb-1">This workspace was not signed in to Claude, so there was nothing to sign out of.</p>}
              {signInExplanation(reason, status) && (
                <p className="text-sm text-slate-400 max-w-sm mb-4">{signInExplanation(reason, status)}</p>
              )}
            </>
          )}
          {reason !== 'unavailable' && !awaiting && (
            <div className="w-full max-w-sm space-y-3">
              <div>
                <div role="radiogroup" aria-label="Account type" className="flex rounded-md border border-slate-700 bg-slate-800/60 p-0.5">
                  {CLAUDE_LOGIN_METHODS.map((m) => {
                    const selected = m.method === method;
                    return (
                      <button
                        key={m.method}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setChosen(m.method)}
                        disabled={busy || login.phase === 'starting'}
                        className={`flex-1 px-2 py-1.5 rounded text-xs font-medium transition-colors ${selected ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-xs text-slate-500">{flow.description}</p>
              </div>
              <button
                type="button"
                onClick={start}
                disabled={busy || login.phase === 'starting'}
                className="mx-auto flex items-center gap-2 px-4 py-2 rounded-md bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-sm font-medium"
              >
                {busy || login.phase === 'starting' ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                {signInActionLabel(reason)}
              </button>
            </div>
          )}
          {awaiting && url && (
            <div className="w-full max-w-sm text-left rounded-lg border border-slate-700 bg-slate-800/60 p-3 space-y-3">
              <div className="text-xs text-slate-300">
                <span className="font-semibold text-white">1.</span> Open the {flow.site} sign-in page and approve — it shows a code.
              </div>
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center justify-center gap-2 w-full px-3 py-2 rounded-md bg-slate-700 hover:bg-slate-600 text-white text-sm"
              >
                <ExternalLink className="w-4 h-4" /> Open the {flow.site} sign-in page
              </a>
              <div className="text-xs text-slate-300">
                <span className="font-semibold text-white">2.</span> Paste the code here.
              </div>
              <div className="flex items-stretch gap-2">
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                  disabled={login.phase === 'verifying'}
                  aria-label="Sign-in code"
                  placeholder="Paste the code"
                  autoComplete="off"
                  spellCheck={false}
                  className="flex-1 min-w-0 rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-600 focus:outline-none focus-visible:ring-0 focus:border-violet-600 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={busy || !code.trim() || login.phase === 'verifying'}
                  className="px-3 py-2 rounded-md bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-sm font-medium"
                >
                  {login.phase === 'verifying' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Verify'}
                </button>
              </div>
              {login.phase === 'awaiting-code' && login.error && <p className="text-xs text-red-300">{login.error}</p>}
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Signing in with {flow.label}</span>
                <button type="button" onClick={() => void cancel()} className="hover:text-slate-300">Cancel</button>
              </div>
            </div>
          )}
          {/* Another Claude account in the pool still works: switching to it is
              quicker than signing this one in again, and lands the same way. */}
          {switchTo && !signedOut && !awaiting && reason !== 'unavailable' && (
            <button
              type="button"
              onClick={() => void switchToOtherAccount(switchTo.id)}
              disabled={pool.busy !== null || busy}
              className="mt-3 flex items-center gap-2 text-xs text-violet-300 hover:text-violet-200 disabled:opacity-50"
            >
              {pool.busy === `activate:${switchTo.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowRightLeft className="w-3.5 h-3.5" />}
              Use {switchTo.email} instead
            </button>
          )}
          {runhqOffer && !signedOut && !awaiting && reason !== 'unavailable' && (
            <button
              type="button"
              onClick={() => void useRunhqPool()}
              disabled={pool.busy !== null || busy}
              className="mt-3 flex items-center gap-2 text-xs text-violet-300 hover:text-violet-200 disabled:opacity-50"
              data-testid="claude-login-use-runhq-pool"
            >
              {pool.busy === 'runhq' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowRightLeft className="w-3.5 h-3.5" />}
              Use RunHQ pool instead
            </button>
          )}
          {pool.actionError && <p className="mt-2 text-xs text-red-300 max-w-sm">{pool.actionError}</p>}
          {login.phase === 'failed' && (
            <p className="mt-3 text-xs text-red-300 max-w-sm">{login.error}</p>
          )}
          {error && <p className="mt-3 text-xs text-red-300 max-w-sm">{error}</p>}
          {detail && !awaiting && (
            <p className="text-[11px] text-slate-600 font-mono max-w-sm mt-3 truncate" title={detail}>{detail}</p>
          )}
          {/* The way out. A session that could not authenticate has none — the
              chat behind this panel does not work — so it offers the re-check
              instead. Signing out is offered here rather than anywhere
              permanent: it is one line, on the screen where it is relevant. */}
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

export default ClaudeLoginPanel;
