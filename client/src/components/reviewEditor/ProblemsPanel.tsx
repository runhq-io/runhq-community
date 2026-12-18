/**
 * ProblemsPanel — the AI audit's findings as VS Code's Problems list.
 *
 * The findings are already anchored to a diff file and line by
 * `anchorAuditIssues`; this turns each into a jump target, so a reviewer works
 * the audit as a worklist instead of scrolling to find what it referred to.
 * Findings that couldn't be anchored to a file in the diff are still listed —
 * silently dropping a critical finding because its path didn't match would be
 * the worst possible failure mode here.
 */
import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { PrAuditIssue } from '@runhq/server-protocol';
import type { AnchoredIssue } from '../diff/auditAnchoring';

const SEVERITY_COLOR: Record<PrAuditIssue['severity'], string> = {
  critical: 'text-red-400',
  major: 'text-amber-400',
  minor: 'text-slate-400',
};

export const ProblemsPanel: React.FC<{
  issues: AnchoredIssue[];
  /** Index of the finding currently focused by F8 navigation. */
  activeIssue: number | null;
  onSelect: (issueIndex: number) => void;
}> = ({ issues, activeIssue, onSelect }) => (
  <section aria-label="Audit findings" className="border-t border-slate-800 flex flex-col min-h-0">
    <h3 className="px-3 py-1.5 text-[11px] uppercase tracking-wide text-slate-500 flex items-center gap-1.5 shrink-0">
      Problems
      <span className="rounded-full bg-slate-800 px-1.5 text-[10px] text-slate-300">{issues.length}</span>
    </h3>
    {issues.length === 0 ? (
      <p className="px-3 pb-2 text-[11px] text-slate-600">No findings.</p>
    ) : (
      <ul className="overflow-y-auto pb-1">
        {issues.map((a, i) => (
          <li key={i}>
            <button
              type="button"
              onClick={() => onSelect(i)}
              disabled={a.fileIndex === null}
              title={a.issue.detail}
              className={`w-full text-left px-3 py-1 flex items-start gap-1.5 ${
                activeIssue === i ? 'bg-slate-700/70' : 'hover:bg-slate-800/60'
              } disabled:opacity-60 disabled:hover:bg-transparent`}
            >
              <AlertTriangle
                aria-hidden="true"
                className={`w-3 h-3 shrink-0 mt-0.5 ${SEVERITY_COLOR[a.issue.severity]}`}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[11px] text-slate-200 truncate">{a.issue.title}</span>
                {a.issue.file && (
                  <span className="block text-[10px] font-mono text-slate-500 truncate">
                    {a.issue.file}
                    {a.line != null ? `:${a.line}` : ''}
                    {a.fileIndex === null ? ' · not in this diff' : ''}
                  </span>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
    )}
  </section>
);

export default ProblemsPanel;
