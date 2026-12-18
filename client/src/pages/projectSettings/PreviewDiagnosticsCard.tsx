import React, { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, MinusCircle, RotateCw, XCircle } from 'lucide-react';
import type { BootStage, StageRecord } from '@runhq/server-protocol';
import { usePreviewDiagnostics } from '../../hooks/usePreviewDiagnostics';
import { formatRelativeTime } from '../../utils/relativeTime';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { EditorButton, StatusChip } from '../../components/users/crmControls';

const STAGE_LABELS: Record<BootStage, string> = {
  resolve_branch: 'Resolve branch',
  worktree: 'Worktree',
  env_copy: 'Copy env',
  setup: 'Setup',
  start_command: 'Start command',
  port_probe: 'Port probe',
};

const StageIcon: React.FC<{ status: StageRecord['status'] }> = ({ status }) => {
  switch (status) {
    case 'pass': return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" />;
    case 'fail': return <XCircle className="h-4 w-4 shrink-0 text-rose-300" />;
    case 'skipped': return <MinusCircle className="h-4 w-4 shrink-0 text-slate-500" />;
    case 'running': return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-300" />;
  }
};

/** One stage's checklist row: icon + label, the failing stage's error text,
 * and — when the stage recorded any output — a collapsed-by-default toggle
 * revealing the tail (kept collapsed by default since a full command's
 * output can be long and most stages pass without needing to be read). */
const StageRow: React.FC<{ stage: StageRecord }> = ({ stage }) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-2.5 text-sm">
        <StageIcon status={stage.status} />
        <span className={stage.status === 'skipped' ? 'text-slate-400' : 'text-slate-200'}>{STAGE_LABELS[stage.stage]}</span>
        {stage.outputTail && (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            aria-expanded={expanded}
            className="ml-auto flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-200"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            Output
          </button>
        )}
      </div>
      {stage.status === 'fail' && stage.error && (
        <div className="mt-1 pl-[26px] text-xs text-rose-300">{stage.error}</div>
      )}
      {expanded && stage.outputTail && (
        <pre className="ml-[26px] mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-slate-900 p-2 font-mono text-xs text-slate-400">
          {stage.outputTail}
        </pre>
      )}
    </li>
  );
};

interface PreviewDiagnosticsCardProps {
  projectId: string;
}

/**
 * PR Preview settings sub-tab: shows the last preview boot pipeline run
 * (baseline or PR) — a per-stage checklist, the failing stage's error and
 * output tail, and a "Restart preview" action that stops the current
 * baseline cycle so the next visit reboots from scratch (Task 10's
 * `POST .../preview/restart`; it doesn't itself start a new boot, hence the
 * refetch delay in {@link usePreviewDiagnostics}).
 *
 * `report` is `null` only before the first fetch settles; the server itself
 * never 404s, so once loaded it's always at least the explicit empty shape
 * (`kind: null`) — that and the "no boot yet" UI are treated identically
 * here since there's nothing meaningful to show in either case.
 */
export const PreviewDiagnosticsCard: React.FC<PreviewDiagnosticsCardProps> = ({ projectId }) => {
  const { report, restart, restarting } = usePreviewDiagnostics(projectId);
  const [restartError, setRestartError] = useState<string | null>(null);

  const handleRestart = () => {
    setRestartError(null);
    restart().catch((err) => setRestartError(err instanceof Error ? err.message : 'Failed to restart preview'));
  };

  const empty = !report || report.kind === null;
  const status = empty ? null
    : report.ok === false ? <StatusChip tone="bad">Failed</StatusChip>
      : report.ok === true ? <StatusChip tone="good">Passed</StatusChip>
        : <StatusChip tone="info">Running</StatusChip>;

  return (
    <SettingsSection
      title="Last boot"
      badge={status}
      action={
        <EditorButton disabled={restarting} onClick={handleRestart}>
          <RotateCw className={`h-3.5 w-3.5 ${restarting ? 'animate-spin' : ''}`} /> Restart preview
        </EditorButton>
      }
    >
      {restartError && (
        <p className="text-xs text-rose-300" role="alert">{restartError}</p>
      )}

      {empty ? (
        <p className="text-sm text-slate-400">No preview boots yet.</p>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-slate-400">
            {report.kind === 'baseline' ? 'Main preview' : 'PR preview'} · {formatRelativeTime(report.finishedAt ?? report.startedAt)}
          </p>
          <ul className="divide-y divide-slate-700/60 rounded-lg border border-slate-700/70">
            {report.stages.map((stage, i) => (
              <StageRow key={`${stage.stage}-${i}`} stage={stage} />
            ))}
          </ul>
        </div>
      )}
    </SettingsSection>
  );
};
