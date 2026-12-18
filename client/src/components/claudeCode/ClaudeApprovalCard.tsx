/**
 * ClaudeApprovalCard — a tool call the coder holds for the person: what it
 * would run or change, and Deny / Allow / Always allow.
 *
 * Built from the server's announcement alone (the reducer's ClaudeApproval):
 * the call's own line may not be drawn at all (a subagent's), and its context
 * — why it asked, what "always" would allow — is only on the CLI's request.
 *
 * Typing into the composer while it waits denies the call and tells Claude
 * what to do instead (ClaudeCodeViewport's `send`), as the terminal's "No,
 * and tell Claude what to do differently" does.
 */
import React from 'react';
import { Loader2, ShieldQuestion } from 'lucide-react';
import { approvalDiff, approvalSubject, describeAlwaysAllow, type ClaudeApproval, type ClaudeApprovalDecision } from '@runhq/ui';

const BUTTON = 'rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

const DIFF_LINE: Record<'del' | 'add' | 'context', string> = {
  del: 'bg-rose-950/50 text-rose-200',
  add: 'bg-emerald-950/50 text-emerald-200',
  context: 'text-slate-500',
};
const DIFF_MARK: Record<'del' | 'add' | 'context', string> = { del: '-', add: '+', context: ' ' };

export const ClaudeApprovalCard: React.FC<{
  approval: ClaudeApproval;
  /** An answer is on its way (this card's or another). */
  busy: boolean;
  /** A viewer who may read the job but not instruct it. */
  readOnly: boolean;
  /** The subagent that asked, as its task is described; null when not known. */
  agentName?: string | null;
  onDecide: (decision: ClaudeApprovalDecision) => void;
}> = ({ approval, busy, readOnly, agentName, onDecide }) => {
  const subject = approvalSubject(approval);
  const diff = approvalDiff(approval);
  const always = approval.alwaysAllow ? describeAlwaysAllow(approval.alwaysAllow) : [];
  const plan = approval.toolName === 'ExitPlanMode' && typeof approval.input.plan === 'string' ? approval.input.plan : null;
  // No one-tap approve: the whole request is on the card, so what is allowed is what was read.
  const fullInput = !approval.oneTap && !plan && !diff ? JSON.stringify(approval.input, null, 2) : null;
  const disabled = busy || readOnly;

  return (
    <div
      className="rounded-xl ring-1 ring-inset ring-amber-500/30 bg-slate-800/70 px-4 py-3 space-y-2"
      data-testid="claude-approval"
      role="group"
      aria-label={`${approval.toolName} needs your approval`}
    >
      <div className="flex items-center gap-2 text-[13px] text-slate-100 min-w-0">
        <ShieldQuestion className="w-4 h-4 shrink-0 text-amber-300" />
        <span className="font-medium">{plan ? 'Ready to leave plan mode' : `Allow ${approval.title ?? approval.toolName}?`}</span>
        {approval.agentId && <span className="min-w-0 truncate text-[11px] text-slate-400">· {agentName ? `subagent ${agentName}` : 'subagent'}</span>}
      </div>

      {subject && !plan && (
        subject.kind === 'command'
          ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950/70 px-3 py-2 font-mono text-[12px] text-slate-100">{subject.text}</pre>
          : <div className={`break-all text-[12px] ${subject.kind === 'path' ? 'font-mono text-slate-200' : 'text-slate-300'}`}>{subject.text}</div>
      )}
      {approval.description && approval.description !== subject?.text && (
        <div className="text-[12px] text-slate-400 break-words">{approval.description}</div>
      )}

      {diff && (
        <div className="max-h-64 overflow-auto rounded-lg bg-slate-950/70 py-1 font-mono text-[12px] leading-[1.45]">
          {diff.lines.map((line, i) => (
            <div key={i} className={`whitespace-pre-wrap break-all px-3 ${DIFF_LINE[line.kind]}`}>
              <span className="select-none opacity-60">{DIFF_MARK[line.kind]} </span>{line.text}
            </div>
          ))}
          {diff.hiddenLines > 0 && <div className="px-3 text-slate-500">… {diff.hiddenLines} more lines</div>}
        </div>
      )}
      {plan && <div className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-950/70 px-3 py-2 text-[13px] text-slate-200">{plan}</div>}
      {fullInput && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-950/70 px-3 py-2 font-mono text-[12px] text-slate-200">{fullInput}</pre>}
      {approval.inputTruncated && <div className="text-[11px] text-amber-300/90">Shown in part — the call is longer.</div>}

      {approval.reason && <div className="text-[12px] text-slate-300 break-words"><span className="text-slate-500">Why: </span>{approval.reason}</div>}
      {approval.blockedPath && approval.blockedPath !== subject?.text && (
        <div className="text-[12px] text-slate-400 break-all">Outside the allowed folders: <span className="font-mono text-slate-300">{approval.blockedPath}</span></div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button type="button" disabled={disabled} onClick={() => onDecide('deny')} className={`${BUTTON} bg-slate-700 text-slate-100 hover:bg-slate-600`}>
          Deny
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onDecide('allow')}
          className={`${BUTTON} bg-violet-600 text-white hover:bg-violet-500`}
        >
          {busy && <Loader2 className="mr-1 inline w-3 h-3 animate-spin" />}
          {plan ? 'Approve plan' : 'Allow'}
        </button>
        {always.length > 0 && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onDecide('allowAlways')}
            title={always.join('\n')}
            className={`${BUTTON} bg-slate-700 text-slate-100 hover:bg-slate-600`}
          >
            Always allow
          </button>
        )}
        {always.length > 0 && <span className="min-w-0 text-[11px] text-slate-400 break-words">{always.join(' · ')}</span>}
      </div>
      {!readOnly && <div className="text-[11px] text-slate-500">Or type what to do instead.</div>}
    </div>
  );
};

export default ClaudeApprovalCard;
