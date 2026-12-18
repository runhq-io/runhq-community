import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { deployAuditSkipToggleable, type DeployRecord } from '@runhq/server-protocol';

/**
 * A running deploy's audits it has not reached yet, each a checkbox: untick
 * one to skip it (the run goes on without it), tick it back before the run
 * gets there. Nothing renders once every audit has started or the run ended.
 */
export const RunAuditToggles: React.FC<{
  record: DeployRecord;
  /** The viewer may change the run (Manage Project). */
  canEdit: boolean;
  /** Audit ids whose change is in flight. */
  toggling: ReadonlySet<string>;
  onToggle: (rec: DeployRecord, auditId: string, skipped: boolean) => void;
}> = ({ record, canEdit, toggling, onToggle }) => {
  const ahead = (record.audits ?? []).filter((a) => deployAuditSkipToggleable(record, a.auditId));
  if (!ahead.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="deploy-run-audit-toggles">
      {ahead.map((a) => {
        const runs = a.outcome === 'queued';
        return (
          <label
            key={a.auditId}
            title={!canEdit ? 'You need the Manage Project permission to change a deploy' : runs ? `Untick to skip ${a.name}` : `Tick to run ${a.name}`}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
              runs ? 'border-violet-400/40 text-slate-100' : 'border-slate-700 text-slate-500 line-through'
            } ${canEdit ? 'cursor-pointer hover:bg-slate-800' : 'cursor-not-allowed'}`}
          >
            <input
              type="checkbox"
              data-testid={`deploy-run-audit-toggle-${a.auditId}`}
              checked={runs}
              disabled={!canEdit || toggling.has(a.auditId)}
              onChange={(e) => onToggle(record, a.auditId, !e.target.checked)}
              className="h-3.5 w-3.5 cursor-pointer rounded border-slate-500 bg-slate-900 accent-blue-300 disabled:cursor-not-allowed"
            />
            <ShieldCheck size={12} className={runs ? 'text-violet-300' : 'text-slate-500'} aria-hidden />
            {a.name}
          </label>
        );
      })}
    </div>
  );
};
