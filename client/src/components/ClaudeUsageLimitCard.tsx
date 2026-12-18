/**
 * ClaudeUsageLimitCard — the job chat's answer to "Claude ran out".
 *
 * Shown in place of the red error when the CLI refused a turn because the
 * workspace's Claude account hit a usage limit (`state.usageLimit`). It says
 * which limit, when it resets, and — read from the account pool (Server
 * settings › Claude accounts) — the way on: the pool is already moving to an
 * account with room, or the person can switch to one, or (none has room) add
 * an account. The refused message is held by the server and goes out again
 * by itself once the account has room; "Retry now" sends it at once.
 */
import React, { useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { ArrowRightLeft, Gauge, Loader2, Plus, RotateCw } from 'lucide-react';
import type { ClaudeUsageLimitHit } from '@runhq/server-protocol';
import { serverBridge, timeUntil, useAppStore, useClaudeAccounts, useConnectionStore, usageLimitAdvice, type PoolView } from '@runhq/ui';
import { buildServerSettingsPath } from '../pages/serverPath';

export interface ClaudeUsageLimitCardProps {
  instanceId: string;
  hit: ClaudeUsageLimitHit | null;
  /** Messages the server holds to send again (0: none it knows of — a replay, say). */
  held: number;
}

/** "Add a Claude account" → Server settings › Inference. Rendered only inside the app's router. */
const AddAccountButton: React.FC<{ serverId: string }> = ({ serverId }) => {
  const navigate = useNavigate();
  const open = () => {
    // The in-memory settings tab wins over the URL's section; clear it first.
    useAppStore.getState().setServerSettingsTab(null);
    navigate(buildServerSettingsPath(serverId, 'inference'));
  };
  return (
    <button
      type="button"
      onClick={open}
      className="inline-flex h-7 items-center gap-1.5 rounded-md bg-amber-300 px-2.5 text-xs font-semibold text-slate-950 hover:bg-amber-200"
    >
      <Plus className="h-3.5 w-3.5" aria-hidden />
      Add a Claude account
    </button>
  );
};

export const ClaudeUsageLimitCard: React.FC<ClaudeUsageLimitCardProps> = ({ instanceId, hit, held }) => {
  const accounts = useClaudeAccounts();
  // The way to Server settings exists only inside the app's router (not, say, a bare embed).
  const inRouter = useInRouterContext();
  const serverId = useConnectionStore((s) => s.serverId);
  const canOpenAccounts = inRouter && !!serverId;
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const pool: PoolView = accounts.status.kind === 'ready' && accounts.snapshot
    ? { kind: 'ready', snapshot: accounts.snapshot }
    : accounts.status.kind === 'forbidden' ? { kind: 'forbidden' } : { kind: 'unavailable' };
  const advice = usageLimitAdvice(hit, pool);
  const resetIn = timeUntil(hit?.resetsAt ?? null, accounts.now);
  const action = advice.action;

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    const res = await serverBridge()?.claudeCode?.retryHeld(instanceId);
    setRetrying(false);
    if (!res?.success) setRetryError(res?.error ?? 'Nothing to send again — type a message to carry on.');
  };

  const followUp = held > 0
    ? action.kind === 'switching' ? 'Your message goes out again on it by itself.'
      : action.kind === 'switch' ? 'Your message goes out again once it switches.'
      : resetIn ? 'Your message goes out again by itself when it resets.' : 'Your message goes out again by itself once there is room.'
    : null;

  return (
    <div className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2.5 text-[13px]" role="status" data-testid="claude-usage-limit">
      <div className="flex items-start gap-2">
        <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-amber-100">
            <span className="font-semibold">{advice.headline}</span>
            {advice.account && <span className="text-amber-200/80"> on {advice.account}</span>}
            {resetIn && <span className="text-amber-200/80"> · {resetIn === 'now' ? 'resets now' : `resets in ${resetIn}`}</span>}
          </div>
          <div className="text-xs text-amber-200/80">
            {action.kind === 'switching' && (
              <span><Loader2 className="mr-1.5 inline h-3 w-3 animate-spin align-[-2px]" aria-hidden />Moving to {action.account.email}.</span>
            )}
            {action.kind === 'add' && advice.allAtLimit && 'Every Claude account is at its limit.'}
            {action.kind === 'ask_admin' && 'A workspace admin can add another Claude account to keep going.'}
            {followUp && <> {followUp}</>}
          </div>
          {(action.kind === 'switch' || (action.kind === 'add' && canOpenAccounts) || held > 0) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {action.kind === 'switch' && (
                <button
                  type="button"
                  onClick={() => void accounts.activate(action.account.id)}
                  disabled={accounts.busy !== null}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md bg-amber-300 px-2.5 text-xs font-semibold text-slate-950 hover:bg-amber-200 disabled:opacity-60"
                >
                  {accounts.busy === `activate:${action.account.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden />}
                  Switch to {action.account.email}
                </button>
              )}
              {action.kind === 'add' && canOpenAccounts && <AddAccountButton serverId={serverId!} />}
              {held > 0 && (
                <button
                  type="button"
                  onClick={() => void retry()}
                  disabled={retrying}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-700/60 px-2.5 text-xs text-amber-100 hover:bg-amber-900/40 disabled:opacity-60"
                >
                  {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RotateCw className="h-3.5 w-3.5" aria-hidden />}
                  Retry now
                </button>
              )}
            </div>
          )}
          {(retryError || accounts.actionError) && <p className="text-xs text-rose-300" role="alert">{retryError ?? accounts.actionError}</p>}
        </div>
      </div>
    </div>
  );
};

export default ClaudeUsageLimitCard;
