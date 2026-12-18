/**
 * AgentApprovalCard — an action an agent may only take once a person says yes
 * (an approval gate: a host off the egress allowlist, a deploy, a protected
 * push, leaving the sandbox), with Deny / Allow / Always allow.
 *
 * The same card as the coder's own permission prompt (ClaudeApprovalCard), for
 * the gates the server holds outside any coder CLI. Nobody answering before
 * `expiresAt` is a denial, so the time left is on the card.
 */
import React from 'react';
import { Loader2, ShieldQuestion } from 'lucide-react';
import type { AgentApproval, AgentApprovalDecision, AgentApprovalKind } from '@runhq/server-protocol';
import type { AgentApprovalsHook } from '@runhq/ui';

const BUTTON = 'rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

export const AGENT_APPROVAL_KIND_LABEL: Record<AgentApprovalKind, string> = {
  'egress-host': 'Network access',
  deploy: 'Deploy',
  'git-push': 'Push',
  'sandbox-escape': 'Leave the sandbox',
};

/** `1m 05s left`, `42s left`; null once it has expired. */
export function timeLeft(expiresAt: number, now: number): string | null {
  const s = Math.ceil((expiresAt - now) / 1000);
  if (s <= 0) return null;
  if (s < 60) return `${s}s left`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s left`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m left`;
}

export const AgentApprovalCard: React.FC<{
  approval: AgentApproval;
  now: number;
  /** This card's answer is on its way. */
  busy: boolean;
  onDecide: (decision: AgentApprovalDecision) => void;
}> = ({ approval, now, busy, onDecide }) => {
  const label = AGENT_APPROVAL_KIND_LABEL[approval.kind] ?? approval.kind;
  const left = timeLeft(approval.expiresAt, now);
  return (
    <div
      className="rounded-xl ring-1 ring-inset ring-amber-500/30 bg-slate-800/70 px-4 py-3 space-y-2"
      data-testid="agent-approval"
      role="group"
      aria-label={`${label} needs your approval`}
    >
      <div className="flex items-center gap-2 text-[13px] text-slate-100 min-w-0">
        <ShieldQuestion className="w-4 h-4 shrink-0 text-amber-300" />
        <span className="font-medium">Allow {label.toLowerCase()}?</span>
        {left && <span className="ml-auto shrink-0 text-[11px] tabular-nums text-slate-400">{left}</span>}
      </div>
      <div className="break-all rounded-lg bg-slate-950/70 px-3 py-2 font-mono text-[12px] text-slate-100">{approval.subject}</div>
      {approval.summary && <div className="text-[12px] text-slate-300 break-words">{approval.summary}</div>}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button type="button" disabled={busy} onClick={() => onDecide('deny')} className={`${BUTTON} bg-slate-700 text-slate-100 hover:bg-slate-600`}>
          Deny
        </button>
        <button type="button" disabled={busy} onClick={() => onDecide('allow')} className={`${BUTTON} bg-violet-600 text-white hover:bg-violet-500`}>
          {busy && <Loader2 className="mr-1 inline w-3 h-3 animate-spin" />}
          Allow
        </button>
        {approval.offerAlways && (
          <button type="button" disabled={busy} onClick={() => onDecide('allowAlways')} className={`${BUTTON} bg-slate-700 text-slate-100 hover:bg-slate-600`}>
            Always allow
          </button>
        )}
      </div>
    </div>
  );
};

/** The waiting approvals as cards, and the last refusal; nothing at all when none wait. */
export const AgentApprovalList: React.FC<{
  state: Pick<AgentApprovalsHook, 'approvals' | 'now' | 'busy' | 'actionError' | 'decide'>;
  className?: string;
}> = ({ state, className }) => {
  if (state.approvals.length === 0) return null;
  return (
    <div className={`space-y-2 ${className ?? ''}`} data-testid="agent-approvals">
      {state.approvals.map((a) => (
        <AgentApprovalCard
          key={a.id}
          approval={a}
          now={state.now}
          busy={state.busy.has(a.id)}
          onDecide={(decision) => void state.decide(a.id, decision)}
        />
      ))}
      {state.actionError && <div role="alert" className="text-[12px] text-rose-300 break-words">{state.actionError}</div>}
    </div>
  );
};
