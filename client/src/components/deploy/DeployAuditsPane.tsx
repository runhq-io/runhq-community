import React, { useState } from 'react';
import { CheckCircle2, XCircle, Loader, Square, AlertTriangle, Circle, CircleDashed, MinusCircle, ShieldCheck, Ticket as TicketIcon, Copy as CopyIcon, Check, LogIn, RotateCw } from 'lucide-react';
import {
  blockingDeployAuditFindings,
  deployAuditOutcomeBlocks,
  buildDeployAuditFixDescription,
  deployAuditTicketKind,
  isJobDeployAudit,
  type DeployAuditFinding,
  type DeployAuditRun,
  type DeployRecord,
  type DeployTicketKind,
} from '@runhq/server-protocol';
import { formatDeployDuration, useHasPermission } from '@runhq/ui';
import { TerminalViewport } from '../TerminalViewport';
import { CoderSignInDialog, coderSignInLabel } from '../CoderSignInDialog';
import { PRIMARY_BUTTON, SECONDARY_BUTTON, StatusChip } from '../users/crmControls';
import { TOOL_ICONS } from '@/tools/icons';
import {
  AUDIT_OUTCOME_LABEL,
  AUDIT_OUTCOME_TONE,
  SEVERITY_TONE,
  auditBlockLabel,
  auditDurationMs,
  auditJobStatus,
  auditReportedAfterDeploy,
  auditSkillLabel,
} from '@runhq/ui';

const JobIcon = TOOL_ICONS.jobs;
const FILED_TICKET_BUTTON = `${SECONDARY_BUTTON} !border-emerald-500/40 !text-emerald-300`;
const LOG = 'whitespace-pre-wrap break-words rounded-lg border border-slate-700/70 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-300';

/**
 * A run's Audits tab: every audit it asked for, in run order, with what each
 * found. While one runs, its terminal — the coder doing the review — fills the
 * pane under the list, live; finished audits show their findings and, when
 * there are any, the button that starts a job to fix them. One that could not
 * run offers what fixes it: signing the coder in when that is why, and
 * deploying again. A whole-project audit is done by a job of its own: it has
 * no terminal here, so its card says so and opens that job.
 */
export const DeployAuditsPane: React.FC<{
  record: DeployRecord;
  /** The pane is on screen — xterm refits when it comes back. */
  isActive: boolean;
  now: number;
  filedTickets: Partial<Record<DeployTicketKind, string>>;
  onStartFixJob: (rec: DeployRecord, audit: DeployAuditRun) => void;
  /** Deploy this run's environment again with the same steps; absent when the viewer cannot, or one is running. */
  onRedeploy?: (rec: DeployRecord) => void;
  redeploying?: boolean;
  /** Open a job in the Jobs tool — a job-backed audit's job. Absent: no Open job button. */
  onOpenJob?: (jobId: string) => void;
}> = ({ record, isActive, now, filedTickets, onStartFixJob, onRedeploy, redeploying = false, onOpenJob }) => {
  const audits = record.audits ?? [];
  const live = record.outcome === 'running' && record.phase === 'auditing'
    ? audits.find((a) => a.outcome === 'running' && a.terminalId && a.terminalId === record.terminalId) ?? null
    : null;

  if (live) {
    return (
      <div className="h-full flex flex-col" data-testid="deploy-audits-live">
        <ul className="shrink-0 divide-y divide-slate-700/60 border-b border-slate-700/70">
          {audits.map((a) => (
            <li key={a.auditId} className="flex items-center gap-2 px-5 py-2 text-sm">
              <AuditOutcomeIcon outcome={a.outcome} />
              <span className="font-medium text-slate-100">{a.name}</span>
              <span className="text-xs text-slate-400">{AUDIT_OUTCOME_LABEL[a.outcome]}</span>
              {auditDurationMs(a, now) !== null && (
                <span className="ml-auto text-xs text-slate-400 tabular-nums">{formatDeployDuration(auditDurationMs(a, now)!)}</span>
              )}
              {isJobDeployAudit(a) && onOpenJob && (
                <button
                  type="button"
                  onClick={() => onOpenJob(a.jobId!)}
                  data-testid={`deploy-audit-open-job-${a.auditId}`}
                  className={`${SECONDARY_BUTTON} !h-6 ${auditDurationMs(a, now) !== null ? '' : 'ml-auto'}`}
                >
                  <JobIcon size={12} /> Open job
                </button>
              )}
            </li>
          ))}
        </ul>
        <div className="flex-1 min-h-0 bg-slate-950">
          <TerminalViewport terminalId={live.terminalId!} isActive={isActive} />
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto p-5 space-y-4" data-testid="deploy-audits-pane">
      {audits.map((a) => (
        <AuditCard
          key={a.auditId}
          record={record}
          audit={a}
          now={now}
          filedTicketId={filedTickets[deployAuditTicketKind(a.auditId)] ?? null}
          onStartFixJob={() => onStartFixJob(record, a)}
          onRedeploy={onRedeploy ? () => onRedeploy(record) : undefined}
          redeploying={redeploying}
          onOpenJob={a.jobId && onOpenJob ? () => onOpenJob(a.jobId!) : undefined}
        />
      ))}
    </div>
  );
};

const AuditOutcomeIcon: React.FC<{ outcome: DeployAuditRun['outcome'] }> = ({ outcome }) => {
  switch (outcome) {
    case 'running': return <Loader size={15} className="shrink-0 animate-spin text-sky-300" aria-hidden />;
    case 'passed': return <CheckCircle2 size={15} className="shrink-0 text-emerald-300" aria-hidden />;
    case 'blocked': return <XCircle size={15} className="shrink-0 text-rose-300" aria-hidden />;
    case 'incomplete': return <CircleDashed size={15} className="shrink-0 text-amber-300" aria-hidden />;
    case 'error': return <AlertTriangle size={15} className="shrink-0 text-amber-300" aria-hidden />;
    case 'cancelled': return <Square size={13} className="shrink-0 text-amber-300" aria-hidden />;
    case 'skipped': return <MinusCircle size={15} className="shrink-0 text-slate-500" aria-hidden />;
    default: return <Circle size={15} className="shrink-0 text-slate-500" aria-hidden />;
  }
};

const AuditCard: React.FC<{
  record: DeployRecord;
  audit: DeployAuditRun;
  now: number;
  filedTicketId: string | null;
  onStartFixJob: () => void;
  onRedeploy?: () => void;
  redeploying: boolean;
  /** Open the job doing this audit; set only for a job-backed one. */
  onOpenJob?: () => void;
}> = ({ record, audit, now, filedTicketId, onStartFixJob, onRedeploy, redeploying, onOpenJob }) => {
  const [copied, setCopied] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  // Signing a coder in changes the account every coder on the workspace runs on.
  const canSignIn = useHasPermission('manage_agent');
  const signIn = audit.outcome === 'error' && audit.signInNeeded && canSignIn ? audit.signInNeeded : null;
  // Deploying again is what is left to do when the audit gave no verdict: it
  // could not run, or it stopped the deploy without reviewing everything.
  const showRedeploy = !!onRedeploy && (audit.outcome === 'error' || (audit.outcome === 'incomplete' && deployAuditOutcomeBlocks(audit)));
  const findings = audit.findings ?? [];
  const blocking = blockingDeployAuditFindings(audit.blockAt, findings);
  const duration = auditDurationMs(audit, now);
  const skill = auditSkillLabel(audit.skillUrl);
  const jobStatus = auditJobStatus(audit, record);
  const openJobButton = onOpenJob && (
    <button
      type="button"
      onClick={onOpenJob}
      data-testid={`deploy-audit-open-job-${audit.auditId}`}
      className={audit.outcome === 'running' ? PRIMARY_BUTTON : SECONDARY_BUTTON}
    >
      <JobIcon size={13} /> Open job
    </button>
  );
  const reportedLate = auditReportedAfterDeploy(audit, record);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(buildDeployAuditFixDescription(record, audit));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable — the findings stay selectable on screen.
    }
  };

  return (
    <div className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4" data-testid={`deploy-audit-${audit.auditId}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <AuditOutcomeIcon outcome={audit.outcome} />
        <ShieldCheck size={14} className="text-violet-300" aria-hidden />
        <span className="text-[15px] font-semibold text-slate-100">{audit.name}</span>
        <StatusChip
          tone={AUDIT_OUTCOME_TONE[audit.outcome]}
          testId={`deploy-audit-outcome-${audit.auditId}`}
        >
          {AUDIT_OUTCOME_LABEL[audit.outcome]}
        </StatusChip>
        {duration !== null && <span className="text-xs text-slate-400 tabular-nums">{formatDeployDuration(duration)}</span>}
        {reportedLate && (
          <span className="text-xs text-slate-400" data-testid={`deploy-audit-reported-late-${audit.auditId}`}>Reported after this deploy ended</span>
        )}
        <span className="ml-auto text-xs text-slate-400">
          {auditBlockLabel(audit.blockAt)}
          {skill && <> · <span className="font-mono">{skill}</span></>}
        </span>
      </div>

      {jobStatus && (
        <p className="mt-3 text-sm text-slate-300" data-testid={`deploy-audit-job-status-${audit.auditId}`}>{jobStatus}</p>
      )}
      {audit.outcome === 'incomplete' && audit.coverage?.notReviewed && (
        <p className="mt-3 break-words text-sm text-amber-200" data-testid={`deploy-audit-not-reviewed-${audit.auditId}`}>
          Not reviewed: {audit.coverage.notReviewed}
        </p>
      )}
      {audit.outcome === 'error' && audit.error && (
        <p className="mt-3 break-words text-sm text-amber-200" data-testid={`deploy-audit-error-${audit.auditId}`}>{audit.error}</p>
      )}
      {(signIn || showRedeploy) && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {signIn && (
            <button type="button" onClick={() => setSigningIn(true)} data-testid={`deploy-audit-sign-in-${audit.auditId}`} className={PRIMARY_BUTTON}>
              <LogIn size={13} /> {coderSignInLabel(signIn)}
            </button>
          )}
          {showRedeploy && (
            <button
              type="button"
              onClick={onRedeploy}
              disabled={redeploying}
              data-testid={`deploy-audit-redeploy-${audit.auditId}`}
              className={signIn ? SECONDARY_BUTTON : PRIMARY_BUTTON}
            >
              <RotateCw size={13} className={redeploying ? 'animate-spin' : undefined} /> Deploy again
            </button>
          )}
        </div>
      )}
      {signingIn && signIn && <CoderSignInDialog coder={signIn} onClose={() => setSigningIn(false)} />}
      {audit.summary && <p className="mt-3 text-sm text-slate-300">{audit.summary}</p>}

      {findings.length > 0 && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onStartFixJob}
              data-testid={`deploy-audit-fix-${audit.auditId}`}
              className={filedTicketId ? FILED_TICKET_BUTTON : blocking.length ? PRIMARY_BUTTON : SECONDARY_BUTTON}
            >
              {filedTicketId ? <><TicketIcon size={13} /> View ticket</> : <><JobIcon size={13} /> Start job to fix findings</>}
            </button>
            <button type="button" onClick={() => void copy()} className={SECONDARY_BUTTON} title="Copy the findings to paste into an existing conversation">
              {copied ? <><Check size={13} className="text-emerald-300" /> Copied</> : <><CopyIcon size={13} /> Copy details</>}
            </button>
            {openJobButton}
          </div>
          <ul className="mt-3 divide-y divide-slate-700/60 border-y border-slate-700/60">
            {findings.map((f, i) => <FindingRow key={i} finding={f} blocks={blocking.includes(f)} />)}
          </ul>
        </>
      )}
      {(audit.outcome === 'passed') && findings.length === 0 && (
        <p className="mt-3 text-sm text-slate-400">No findings.</p>
      )}
      {openJobButton && findings.length === 0 && <div className="mt-3 flex flex-wrap items-center gap-2">{openJobButton}</div>}

      {audit.logTail && (audit.outcome === 'error' || audit.outcome === 'cancelled') && (
        <details className="mt-3">
          <summary className="cursor-pointer text-xs text-slate-400 hover:text-slate-200">Auditor output</summary>
          <pre className={`mt-2 max-h-80 overflow-auto ${LOG}`}>{audit.logTail}</pre>
        </details>
      )}
    </div>
  );
};

const FindingRow: React.FC<{ finding: DeployAuditFinding; blocks: boolean }> = ({ finding, blocks }) => (
  <li className="py-2.5">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <StatusChip tone={SEVERITY_TONE[finding.severity]}>{finding.severity}</StatusChip>
      <span className="font-medium text-slate-100">{finding.title}</span>
      {finding.file && (
        <span className="font-mono text-xs text-slate-400">{finding.file}{finding.line ? `:${finding.line}` : ''}</span>
      )}
      {blocks && <span className="text-xs font-medium text-rose-300">blocks</span>}
    </div>
    {finding.detail && <div className="mt-1 whitespace-pre-wrap break-words text-xs text-slate-300">{finding.detail}</div>}
    {finding.fix && <div className="mt-1 whitespace-pre-wrap break-words text-xs text-emerald-200/90">Fix: {finding.fix}</div>}
  </li>
);
