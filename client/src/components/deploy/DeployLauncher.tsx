import React from 'react';
import { Rocket, Loader, Settings as SettingsIcon, AlertTriangle, CheckCircle2, ShieldCheck, Plus, ListPlus, Clock } from 'lucide-react';
import type { DeployEnvironment, DeployAudit, Project, DeployRecord, QueuedDeploy } from '@runhq/server-protocol';
import type { DeployPlan, DeploySettingsTab } from '@runhq/ui';
import { DeployFixLoopNote } from './DeployFixLoopNote';
import { ScheduledDeployNote } from './ScheduledDeployNote';
import { SECONDARY_BUTTON, StatusChip } from '../users/crmControls';
import { AUDIT_SCOPE_LABEL, auditBlockLabel, auditCooldownNote, auditSkillLabel } from '@runhq/ui';

/**
 * The Deploy tab's main panel: what the next deploy will do, and the one
 * button that does it. Replaces the old header bar (environment select +
 * Deploy split button + "Force deploy (skip tests)"): the environment is
 * picked here, each step the run will take is a line with its own tick —
 * Tests, every audit, then the deploy command itself — and the big button at
 * the bottom runs exactly what is ticked. While a deploy to the environment is
 * running, the button queues this one to start when that one ends (one per
 * environment).
 */
export const DeployLauncher: React.FC<{
  project: Project;
  environments: DeployEnvironment[];
  selectedEnvId: string;
  selectedEnv: DeployEnvironment | null;
  selectEnv: (id: string) => void;
  envColorById: (id: string | null | undefined) => string;
  plan: DeployPlan;
  stagedTickets: Array<{ canonicalTaskId: string; title: string }>;
  runningForSelectedEnv: DeployRecord | null;
  queuedForSelectedEnv: QueuedDeploy | null;
  onCancelQueued: () => void;
  cancellingQueued: boolean;
  onViewRunning: (id: string) => void;
  triggering: boolean;
  isAdmin: boolean;
  error: string | null;
  onDeploy: () => void;
  /** Open Settings › Deploy, on one of its tabs when given. */
  onOpenSettings: (tab?: DeploySettingsTab) => void;
}> = ({
  project, environments, selectedEnvId, selectedEnv, selectEnv, envColorById, plan, stagedTickets,
  runningForSelectedEnv, queuedForSelectedEnv, onCancelQueued, cancellingQueued, onViewRunning, triggering, isAdmin, error, onDeploy, onOpenSettings,
}) => {
  const disabled = triggering || !selectedEnv || !isAdmin || !!queuedForSelectedEnv;
  const queues = !!runningForSelectedEnv;
  const envLabel = selectedEnv ? ` to ${selectedEnv.name}` : '';
  const stepCount = (plan.runTests ? 1 : 0) + plan.auditIds.length + 1;

  return (
    <div className="h-full flex flex-col" data-testid="deploy-launcher">
      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-5 sm:px-6">
        <div className="mx-auto max-w-2xl">
          <div className="flex items-center gap-3">
            <h2 className="text-xl font-semibold tracking-tight text-slate-100">Deploy</h2>
            <button
              onClick={() => onOpenSettings()}
              aria-label="Open Deploy settings"
              title="Deploy settings"
              className="ml-auto inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
            >
              <SettingsIcon size={15} />
            </button>
          </div>

          {/* Where it goes. */}
          <Section title="Environment">
            <div className="relative max-w-sm">
              <span
                className="pointer-events-none absolute left-3 top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full"
                style={{ backgroundColor: envColorById(selectedEnvId) }}
                aria-hidden
              />
              <select
                value={selectedEnvId}
                // `selectEnv` also invalidates any in-flight preview of the old env.
                onChange={(e) => selectEnv(e.target.value)}
                aria-label="Deploy environment"
                data-testid="deploy-env-select"
                className="h-10 w-full rounded-lg border border-slate-600 bg-slate-900 pl-8 pr-3 text-sm text-slate-100 focus:border-blue-300 focus:outline-none"
              >
                {environments.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name}{env.branch ? ` · ${env.branch}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </Section>

          {/* What it runs, in the order it runs it. */}
          <Section title="Runs" aside={`${stepCount} step${stepCount === 1 ? '' : 's'}`}>
            <ul className="divide-y divide-slate-700/60 overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/40">
              {plan.hasTests && (
                <StepRow
                  testId="deploy-step-tests"
                  checked={plan.runTests}
                  onChange={plan.setRunTests}
                  disabled={!isAdmin}
                  title="Tests"
                  detail={<span className="font-mono">{selectedEnv?.testCommand}</span>}
                  note={!plan.runTests ? <span className="text-amber-300">Skipped — the deploy runs without testing</span> : null}
                />
              )}
              {plan.audits.map((audit) => (
                <AuditStepRow
                  key={audit.id}
                  audit={audit}
                  checked={plan.auditIds.includes(audit.id)}
                  onChange={(run) => plan.setAuditRun(audit.id, run)}
                  disabled={!isAdmin}
                  cooldownNote={plan.cooldowns[audit.id] ? auditCooldownNote(plan.cooldowns[audit.id]!, plan.cooldownsAt) : null}
                />
              ))}
              <li className="flex items-start gap-3 px-4 py-3" data-testid="deploy-step-deploy">
                <CheckCircle2 size={18} className="mt-px shrink-0 text-blue-300" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-slate-100">
                    Deploy to {selectedEnv?.name ?? '—'}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-xs text-slate-400" title={selectedEnv?.command}>
                    {selectedEnv?.command || '(no command configured)'}
                  </div>
                </div>
              </li>
            </ul>
            {plan.audits.length === 0 && isAdmin && (
              <button type="button" onClick={() => onOpenSettings('audits')} className={`${SECONDARY_BUTTON} mt-2`} data-testid="deploy-add-audit">
                <Plus size={13} /> Add an audit
              </button>
            )}
          </Section>

          {/* What it ships. */}
          <Section title="Ships" aside={`${stagedTickets.length} ticket${stagedTickets.length === 1 ? '' : 's'}`}>
            {stagedTickets.length ? (
              <ul className="divide-y divide-slate-700/60 rounded-xl border border-slate-700/70 bg-slate-800/40">
                {stagedTickets.map((t) => (
                  <li key={t.canonicalTaskId} className="flex items-start gap-2.5 px-4 py-2.5 text-sm text-slate-200">
                    <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-emerald-300/80" aria-hidden />
                    <span className="min-w-0 break-words">{t.title}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate-400">No tickets merged or staged for {selectedEnv?.name ?? 'this environment'} yet.</p>
            )}
          </Section>

          <ScheduledDeployNote project={project} canCancel={isAdmin} className="mt-5" />
          <DeployFixLoopNote project={project} canStop={isAdmin} className="mt-2" />
        </div>
      </div>

      {/* The one action, always in reach at the bottom of the panel. */}
      <div className="shrink-0 border-t border-slate-700/70 px-5 py-4 sm:px-6">
        <div className="mx-auto max-w-2xl">
          {error && (
            <div className="mb-2 flex items-center gap-1.5 text-xs text-rose-300">
              <AlertTriangle size={13} /> {error}
            </div>
          )}
          {runningForSelectedEnv && (
            <div className="mb-2 flex items-center gap-2 text-xs text-slate-300" data-testid="deploy-launcher-running">
              <StatusChip tone="info">
                <Loader size={11} className="mr-1 animate-spin" /> Running
              </StatusChip>
              A deploy to {runningForSelectedEnv.environmentName} is running.
              <button type="button" onClick={() => onViewRunning(runningForSelectedEnv.id)} className="font-medium text-blue-300 hover:text-blue-200">
                View
              </button>
            </div>
          )}
          {queuedForSelectedEnv && (
            <div className="mb-2 flex items-center gap-2 text-xs text-slate-300" data-testid="deploy-launcher-queued">
              <StatusChip tone="neutral">
                <Clock size={11} className="mr-1" aria-hidden /> Queued
              </StatusChip>
              <span className="min-w-0">
                Deploys next{runningForSelectedEnv ? ', when this one ends' : ''} · {queuedForSelectedEnv.queuedBy.userName}
              </span>
              {isAdmin && (
                <button
                  type="button"
                  onClick={onCancelQueued}
                  disabled={cancellingQueued}
                  data-testid="deploy-queued-cancel"
                  className="inline-flex items-center gap-1 font-medium text-blue-300 hover:text-blue-200 disabled:opacity-60"
                >
                  {cancellingQueued && <Loader size={11} className="animate-spin" aria-hidden />}
                  Cancel
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            data-testid="deploy-trigger"
            onClick={onDeploy}
            disabled={disabled}
            title={!isAdmin ? 'You need the Manage Project permission to deploy' : undefined}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-blue-300 px-5 text-[15px] font-semibold text-slate-950 transition-colors hover:bg-blue-200 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
          >
            {triggering ? <Loader size={16} className="animate-spin" /> : queues ? <ListPlus size={16} /> : <Rocket size={16} />}
            {queuedForSelectedEnv ? `Deploy${envLabel} queued` : queues ? `Queue deploy${envLabel}` : `Deploy${envLabel}`}
          </button>
        </div>
      </div>
    </div>
  );
};

const Section: React.FC<{ title: string; aside?: string; children: React.ReactNode }> = ({ title, aside, children }) => (
  <section className="mt-5">
    <div className="mb-2 flex items-baseline gap-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</h3>
      {aside && <span className="text-xs text-slate-500">{aside}</span>}
    </div>
    {children}
  </section>
);

const StepRow: React.FC<{
  testId: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title: React.ReactNode;
  detail?: React.ReactNode;
  note?: React.ReactNode;
}> = ({ testId, checked, onChange, disabled, title, detail, note }) => (
  <li>
    <label className={`flex items-start gap-3 px-4 py-3 ${disabled ? '' : 'cursor-pointer hover:bg-slate-800/60'}`}>
      <input
        type="checkbox"
        data-testid={testId}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-500 bg-slate-900 accent-blue-300 disabled:cursor-not-allowed"
      />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-slate-100">{title}</div>
        {detail && <div className="mt-0.5 truncate text-xs text-slate-400">{detail}</div>}
        {note && <div className="mt-1 text-xs">{note}</div>}
      </div>
    </label>
  </li>
);

const AuditStepRow: React.FC<{
  audit: DeployAudit;
  checked: boolean;
  onChange: (run: boolean) => void;
  disabled?: boolean;
  /** Set while the audit is cooling down — why it starts unticked. */
  cooldownNote: string | null;
}> = ({ audit, checked, onChange, disabled, cooldownNote }) => {
  const skill = auditSkillLabel(audit.skillUrl, audit.skillName);
  return (
    <StepRow
      testId={`deploy-step-audit-${audit.id}`}
      checked={checked}
      onChange={onChange}
      disabled={disabled}
      title={
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck size={14} className="text-violet-300" aria-hidden /> {audit.name} audit
        </span>
      }
      detail={
        <>
          {AUDIT_SCOPE_LABEL[audit.scope]} · {auditBlockLabel(audit.blockAt)}
          {skill && <> · skill <span className="font-mono">{skill}</span></>}
        </>
      }
      note={cooldownNote && <span className="text-slate-400" data-testid={`deploy-step-audit-cooldown-${audit.id}`}>{cooldownNote}</span>}
    />
  );
};
