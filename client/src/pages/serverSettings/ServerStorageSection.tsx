import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle, Box, Check, FolderGit2, FolderX, Loader2, Package, RefreshCw, Trash2,
} from 'lucide-react';
import { serverBridge } from '@runhq/ui';
import type {
  StorageCache, StorageSurvey, StorageWorktree, StorageWorktreeRef, StorageWorktreeVerdict, StorageVolume,
} from '@runhq/server-protocol';
import { useStorageSurvey } from '../../hooks/useStorageSurvey';
import { formatBytes } from '../../utils/formatBytes';
import { formatRelativeTime } from '../../utils/relativeTime';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../components/users/crmControls';

/**
 * Server settings › Storage — what is using the disk, and cleaning it up.
 *
 * Four cards over one survey: every project's worktrees with a verdict each,
 * leftover folders git no longer lists, the toolchains' regenerable caches,
 * and Docker's accounting. The headline action removes every worktree the
 * survey calls safe; the server re-proves each one at removal time and
 * refuses what changed, so what this page shows is advice and what the
 * server does is the proof.
 */
export const ServerStorageSection: React.FC = () => {
  const { t } = useTranslation('serverConfig');
  const { status, survey, surveying, rescan, reload, setVolume } = useStorageSurvey();

  return (
    <div className="space-y-5">

      {status.kind === 'loading' && (
        <p className="text-sm text-slate-400 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
      )}
      {status.kind === 'unsupported' && (
        <p className="text-sm text-amber-300">This workspace server does not report storage yet. Update it to use this page.</p>
      )}
      {status.kind === 'error' && (
        <div className="rounded-lg border border-red-800/60 bg-red-950/30 px-4 py-3 text-sm text-red-200 flex items-center gap-3">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="flex-1">{status.message}</span>
          <button type="button" onClick={() => void reload()} className="text-red-100 underline">Retry</button>
        </div>
      )}

      {status.kind === 'ready' && (
        <>
          <CleanUpCard survey={survey} surveying={surveying} onRescan={() => void rescan()} />
          {survey && (
            <>
              {survey.warnings.length > 0 && (
                <ul className="rounded-lg border border-amber-800/60 bg-amber-950/30 px-4 py-3 text-sm text-amber-200 space-y-1" role="status">
                  {survey.warnings.map((w) => <li key={w}>{w}</li>)}
                </ul>
              )}
              <WorktreesCard survey={survey} onChanged={reload} onVolume={setVolume} />
              <OrphansCard survey={survey} onChanged={reload} onVolume={setVolume} />
              <CachesCard survey={survey} onChanged={reload} onVolume={setVolume} />
              <DockerCard survey={survey} onChanged={reload} onVolume={setVolume} />
            </>
          )}
        </>
      )}
    </div>
  );
};

// ── Shared bits ───────────────────────────────────────────────────────────────

interface CardActionProps {
  survey: StorageSurvey;
  /** Re-read the server's survey (it prunes what an action removed). */
  onChanged: () => Promise<void>;
  /** A mutation's fresh volume reading. */
  onVolume: (volume: StorageVolume | null) => void;
}


const VERDICT_LABEL: Record<StorageWorktreeVerdict, string> = {
  safe: 'Safe to remove',
  uncommitted: 'Uncommitted changes',
  unmerged: 'Unmerged',
  in_use: 'In use',
  unknown: 'Unknown',
};

const VERDICT_TITLE: Record<StorageWorktreeVerdict, string> = {
  safe: 'The branch landed (or never diverged), the tree is clean and no job works in it.',
  uncommitted: 'The branch landed, but the tree holds modified or untracked files.',
  unmerged: 'The branch has commits the base branch does not.',
  in_use: 'A job that has not completed still works in this worktree.',
  unknown: 'Not measured yet, or the tree could not be read.',
};

const VERDICT_CLASS: Record<StorageWorktreeVerdict, string> = {
  safe: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  uncommitted: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  unmerged: 'bg-blue-500/15 text-blue-300 border-blue-500/30',
  in_use: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
  unknown: 'bg-slate-500/15 text-slate-400 border-slate-500/30',
};

const VERDICT_ORDER: StorageWorktreeVerdict[] = ['safe', 'uncommitted', 'unmerged', 'in_use', 'unknown'];

/** The bytes a set of worktrees holds, and whether any is still unmeasured. */
function sumSizes(rows: readonly { sizeBytes: number | null }[]): { totalBytes: number; hasUnknownSize: boolean } {
  let totalBytes = 0;
  let hasUnknownSize = false;
  for (const r of rows) {
    if (r.sizeBytes == null) hasUnknownSize = true;
    else totalBytes += r.sizeBytes;
  }
  return { totalBytes, hasUnknownSize };
}

const sizeLabel = (s: { totalBytes: number; hasUnknownSize: boolean }) => `${formatBytes(s.totalBytes) || '0 B'}${s.hasUnknownSize ? '+' : ''}`;

/**
 * A two-step button: the first click turns it into its own confirmation, the
 * second carries the action out. For actions that are destructive but not
 * dangerous (a safe removal, a cache) a modal would be ceremony.
 */
const ConfirmButton: React.FC<{
  label: React.ReactNode;
  confirmLabel: React.ReactNode;
  disabled?: boolean;
  busy?: boolean;
  tone?: 'primary' | 'danger';
  onConfirm: () => Promise<void> | void;
  className?: string;
}> = ({ label, confirmLabel, disabled, busy, tone = 'primary', onConfirm, className }) => {
  const [arming, setArming] = useState(false);
  const toneClass = tone === 'danger' ? 'bg-rose-300 font-semibold text-slate-950 hover:bg-rose-200' : 'bg-blue-300 font-semibold text-slate-950 hover:bg-blue-200';
  if (!arming) {
    return (
      <button
        type="button"
        disabled={disabled || busy}
        onClick={() => setArming(true)}
        className={`inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 text-xs ${toneClass} disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400 ${className ?? ''}`}
      >
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
        {label}
      </button>
    );
  }
  return (
    <span className={`inline-flex items-center gap-2 ${className ?? ''}`}>
      <span className="text-xs text-slate-300">{confirmLabel}</span>
      <button
        type="button"
        onClick={() => { setArming(false); void onConfirm(); }}
        className={`inline-flex h-8 items-center gap-1 rounded-lg px-3 text-xs ${toneClass}`}
      >
        <Check className="w-4 h-4" /> Confirm
      </button>
      <button type="button" onClick={() => setArming(false)} className="inline-flex h-8 items-center rounded-lg border border-slate-600 px-3 text-xs text-slate-200 hover:bg-slate-700/60">
        Cancel
      </button>
    </span>
  );
};

/** What an action did, said once under the card that did it. */
const Outcome: React.FC<{ outcome: { tone: 'ok' | 'warn' | 'error'; text: string; details?: string[] } | null }> = ({ outcome }) => {
  if (!outcome) return null;
  const cls = outcome.tone === 'ok'
    ? 'border-emerald-800/60 bg-emerald-950/30 text-emerald-200'
    : outcome.tone === 'warn'
      ? 'border-amber-800/60 bg-amber-950/30 text-amber-200'
      : 'border-red-800/60 bg-red-950/30 text-red-200';
  return (
    <div className={`rounded-lg border px-4 py-3 text-sm ${cls}`} role="status">
      <p>{outcome.text}</p>
      {outcome.details && outcome.details.length > 0 && (
        <ul className="mt-1.5 space-y-0.5 text-[13px] opacity-90 max-h-40 overflow-y-auto">
          {outcome.details.map((d) => <li key={d}>{d}</li>)}
        </ul>
      )}
    </div>
  );
};

type ActionOutcome = React.ComponentProps<typeof Outcome>['outcome'];

// ── Volume ────────────────────────────────────────────────────────────────────

/** What every reclaim action on this page could free right now, added up. */
function reclaimableBytes(survey: StorageSurvey): number {
  let total = 0;
  for (const w of survey.worktrees) if (w.verdict === 'safe' && w.sizeBytes != null) total += w.sizeBytes;
  for (const o of survey.orphans) if (o.sizeBytes != null) total += o.sizeBytes;
  for (const c of survey.caches) if (c.present && c.reclaimableBytes != null) total += c.reclaimableBytes;
  if (survey.docker) {
    total += survey.docker.images.reclaimableBytes + survey.docker.containers.reclaimableBytes + survey.docker.buildCache.reclaimableBytes;
  }
  return total;
}

/**
 * Finding space to reclaim — optional, and only on request: a survey walks
 * every worktree and cache and can take a minute. How full the disk is, and
 * growing it, is the card above (StorageDiskCard), which waits on nothing.
 */
const CleanUpCard: React.FC<{ survey: StorageSurvey | null; surveying: boolean; onRescan: () => void }> = ({ survey, surveying, onRescan }) => (
  <SettingsSection
    title="Clean up"
    testId="storage-cleanup"
    action={
      <button type="button" onClick={onRescan} disabled={surveying} className={survey ? SECONDARY_BUTTON : PRIMARY_BUTTON}>
        {surveying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        {surveying ? 'Scanning…' : survey ? 'Scan again' : 'Find what to clean up'}
      </button>
    }
  >
    {survey ? (
      <p className="text-sm text-slate-300">
        Up to <span className="font-medium text-slate-100">{formatBytes(reclaimableBytes(survey)) || '0 B'}</span> can be freed
        <span className="text-slate-400"> · scanned {formatRelativeTime(survey.surveyedAt)}</span>
      </p>
    ) : (
      <p className="text-sm text-slate-400">
        {surveying
          ? 'Looking for old worktrees, leftover folders, caches and Docker data. This can take a minute.'
          : 'Finds old worktrees, leftover folders, caches and Docker data you can safely remove.'}
      </p>
    )}
  </SettingsSection>
);

// ── Worktrees ─────────────────────────────────────────────────────────────────

const key = (w: StorageWorktreeRef) => `${w.projectId}\u0000${w.worktreePath}`;

/** What a tree holds checked out: its branch, or the commit a detached HEAD sits on. */
const checkoutLabel = (w: StorageWorktree) => w.branch ?? `detached at ${w.headCommit.slice(0, 7)}`;

const WorktreesCard: React.FC<CardActionProps> = ({ survey, onChanged, onVolume }) => {
  const [filter, setFilter] = useState<StorageWorktreeVerdict | 'all'>('all');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // Worktrees with a removal in flight. Removal runs in the background: the
  // rows say so, and everything else on the page stays usable meanwhile.
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
  const [outcome, setOutcome] = useState<ActionOutcome>(null);

  const rows = survey.worktrees;
  const counts = useMemo(() => {
    const c: Record<StorageWorktreeVerdict, number> = { safe: 0, uncommitted: 0, unmerged: 0, in_use: 0, unknown: 0 };
    for (const w of rows) c[w.verdict] += 1;
    return c;
  }, [rows]);
  const safeRows = useMemo(() => rows.filter((w) => w.verdict === 'safe' && !removing.has(key(w))), [rows, removing]);
  const safeSize = useMemo(() => sumSizes(safeRows), [safeRows]);
  const allSize = useMemo(() => sumSizes(rows), [rows]);
  const projectCount = useMemo(() => new Set(rows.map((w) => w.projectId)).size, [rows]);
  const visible = useMemo(() => {
    const list = filter === 'all' ? rows : rows.filter((w) => w.verdict === filter);
    // Largest first — the point of the page is the space.
    return [...list].sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1));
  }, [rows, filter]);
  const selectedRows = useMemo(() => rows.filter((w) => selected.has(key(w)) && !removing.has(key(w))), [rows, selected, removing]);

  const remove = useCallback(async (targets: StorageWorktree[], mode: 'safe' | 'force'): Promise<void> => {
    const api = serverBridge()?.storage;
    if (!api) {
      setOutcome({ tone: 'error', text: 'Not connected to the workspace server.' });
      return;
    }
    const targetKeys = targets.map(key);
    setRemoving((prev) => new Set([...prev, ...targetKeys]));
    setSelected((prev) => {
      const next = new Set(prev);
      targetKeys.forEach((k) => next.delete(k));
      return next;
    });
    try {
      const result = await api.removeWorktrees({ worktrees: targets.map((w) => ({ projectId: w.projectId, worktreePath: w.worktreePath })), mode });
      onVolume(result.volume);
      const gone = new Set(result.deleted.map(key));
      const freed = sumSizes(targets.filter((w) => gone.has(key(w))));
      const removed = result.deleted.length;
      const details = result.failed.map((f) => {
        const row = targets.find((w) => key(w) === key(f));
        return row ? `${row.task?.title ?? checkoutLabel(row)} (${row.branch ?? row.worktreePath}): ${f.error}` : `${f.worktreePath}: ${f.error}`;
      });
      setOutcome({
        tone: result.failed.length === 0 ? 'ok' : removed > 0 ? 'warn' : 'error',
        text: removed > 0
          ? `Removed ${removed} worktree${removed === 1 ? '' : 's'}, freeing about ${sizeLabel(freed)}.${result.failed.length > 0 ? ` ${result.failed.length} left alone:` : ''}`
          : `Nothing was removed.${result.failed.length > 0 ? ` ${result.failed.length} left alone:` : ''}`,
        details,
      });
      await onChanged();
    } catch (err) {
      setOutcome({ tone: 'error', text: err instanceof Error ? err.message : 'Could not remove the worktrees.' });
    } finally {
      setRemoving((prev) => {
        const next = new Set(prev);
        targetKeys.forEach((k) => next.delete(k));
        return next;
      });
    }
  }, [onChanged, onVolume]);

  const toggle = (w: StorageWorktree) => setSelected((prev) => {
    const next = new Set(prev);
    const k = key(w);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });
  const selectable = visible.filter((w) => !removing.has(key(w)));
  const allVisibleSelected = selectable.length > 0 && selectable.every((w) => selected.has(key(w)));
  const toggleAllVisible = () => setSelected((prev) => {
    const next = new Set(prev);
    if (allVisibleSelected) selectable.forEach((w) => next.delete(key(w)));
    else selectable.forEach((w) => next.add(key(w)));
    return next;
  });

  const selectedAllSafe = selectedRows.length > 0 && selectedRows.every((w) => w.verdict === 'safe');
  const selectedSize = sumSizes(selectedRows);

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 overflow-hidden">
      <div className="px-5 py-4 flex items-center gap-3 flex-wrap border-b border-slate-700/60">
        <FolderGit2 className="w-5 h-5 text-slate-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold text-slate-100">Worktrees</h3>
          <p className="text-xs text-slate-400">
            {rows.length} across {projectCount} project{projectCount === 1 ? '' : 's'} · {sizeLabel(allSize)}
          </p>
        </div>
        <ConfirmButton
          disabled={safeRows.length === 0}
          label={<><Trash2 className="w-4 h-4" /> Remove {safeRows.length} safe worktree{safeRows.length === 1 ? '' : 's'}{safeRows.length > 0 ? ` (${sizeLabel(safeSize)})` : ''}</>}
          confirmLabel={`Remove ${safeRows.length} worktree${safeRows.length === 1 ? '' : 's'} whose branches landed and whose trees are clean, freeing about ${sizeLabel(safeSize)}?`}
          onConfirm={async () => { await remove(safeRows, 'safe'); }}
        />
      </div>
      {/* Beside the action that produced it: under a long table it is never seen. */}
      {outcome && <div className="px-5 py-3 border-b border-slate-700/60"><Outcome outcome={outcome} /></div>}

      {rows.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-slate-400">No worktrees on this server.</p>
      ) : (
        <>
          <div className="px-5 py-3 flex items-center gap-2 flex-wrap border-b border-slate-700/60" role="tablist" aria-label="Filter worktrees">
            <FilterChip active={filter === 'all'} onClick={() => setFilter('all')} label={`All (${rows.length})`} />
            {VERDICT_ORDER.map((v) => (
              <FilterChip key={v} active={filter === v} onClick={() => setFilter(v)} label={`${VERDICT_LABEL[v]} (${counts[v]})`} />
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs font-semibold text-slate-400">
                <tr className="border-b border-slate-700/60">
                  <th className="px-4 py-2 w-8">
                    <input type="checkbox" aria-label="Select all shown worktrees" checked={allVisibleSelected} onChange={toggleAllVisible} />
                  </th>
                  <th className="text-left px-2 py-2 font-medium">Worktree</th>
                  <th className="text-left px-2 py-2 font-medium">Project</th>
                  <th className="text-right px-2 py-2 font-medium">Size</th>
                  <th className="text-left px-2 py-2 font-medium">Status</th>
                  <th className="text-left px-4 py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700/40">
                {visible.map((w) => {
                  const isRemoving = removing.has(key(w));
                  return (
                  <tr key={key(w)} className={isRemoving ? 'opacity-60' : 'hover:bg-slate-700/20'} aria-busy={isRemoving || undefined}>
                    <td className="px-4 py-2">
                      <input type="checkbox" aria-label={`Select ${w.branch ?? w.worktreePath}`} checked={!isRemoving && selected.has(key(w))} disabled={isRemoving} onChange={() => toggle(w)} />
                    </td>
                    <td className="px-2 py-2 min-w-0 max-w-[24rem]">
                      <span className="block truncate text-slate-200" title={w.worktreePath}>{w.task ? w.task.title : checkoutLabel(w)}</span>
                      <span className="block truncate text-xs text-slate-400 font-mono">{w.branch ?? w.worktreePath}</span>
                    </td>
                    <td className="px-2 py-2 text-slate-400 whitespace-nowrap">{w.projectName}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-slate-300 whitespace-nowrap">
                      {w.sizeBytes != null ? formatBytes(w.sizeBytes) : w.sizePending ? <span className="text-slate-400">measuring…</span> : <span className="text-slate-400">—</span>}
                    </td>
                    <td className="px-2 py-2 whitespace-nowrap">
                      {isRemoving ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-slate-300">
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> Removing…
                        </span>
                      ) : (
                        <span className={`inline-block px-2 py-0.5 rounded-full border text-[11px] ${VERDICT_CLASS[w.verdict]}`} title={VERDICT_TITLE[w.verdict]}>
                          {VERDICT_LABEL[w.verdict]}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-slate-400 whitespace-nowrap">{w.createdAt != null ? formatRelativeTime(w.createdAt) : '—'}</td>
                  </tr>
                  );
                })}
                {visible.length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-6 text-center text-slate-400">No worktrees with this status.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {selectedRows.length > 0 && (
            <div className="px-5 py-3 border-t border-slate-700/60 flex items-center gap-3 flex-wrap text-sm text-slate-300">
              <span><span className="font-medium text-slate-100">{selectedRows.length}</span> selected · {sizeLabel(selectedSize)}</span>
              {selectedAllSafe ? (
                // Safe rows are re-proved by the server at removal time: no confirmation.
                <button
                  type="button"
                  onClick={() => void remove(selectedRows, 'safe')}
                  className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-300 px-3.5 text-xs font-semibold text-slate-950 hover:bg-blue-200"
                >
                  <Trash2 className="w-4 h-4" /> Remove selected
                </button>
              ) : (
                <ConfirmButton
                  className="ml-auto"
                  tone="danger"
                  label={<><Trash2 className="w-4 h-4" /> Remove selected</>}
                  confirmLabel={`Remove ${selectedRows.length} worktree${selectedRows.length === 1 ? '' : 's'} and their local branches? Unpushed commits are lost.`}
                  onConfirm={() => remove(selectedRows, 'force')}
                />
              )}
              {!selectedAllSafe && (
                <span className="basis-full text-xs text-amber-300">
                  The selection includes worktrees that are not safe to remove — this discards whatever they hold.
                </span>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
};

const FilterChip: React.FC<{ active: boolean; label: string; onClick: () => void }> = ({ active, label, onClick }) => (
  <button
    type="button"
    role="tab"
    aria-selected={active}
    onClick={onClick}
    className={`h-7 whitespace-nowrap rounded-full px-3 text-xs font-medium ring-1 ring-inset transition-colors ${active ? 'bg-blue-900/50 text-slate-100 ring-blue-300/70' : 'text-slate-400 ring-slate-700 hover:text-slate-200 hover:ring-slate-600'}`}
  >
    {label}
  </button>
);

// ── Leftover folders ──────────────────────────────────────────────────────────

const OrphansCard: React.FC<CardActionProps> = ({ survey, onChanged, onVolume }) => {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ActionOutcome>(null);
  const orphans = survey.orphans;
  const size = sumSizes(orphans);

  const removeAll = async () => {
    const api = serverBridge()?.storage;
    if (!api) return;
    setBusy(true);
    try {
      const result = await api.removeOrphans(orphans.map((o) => o.path));
      onVolume(result.volume);
      const freed = sumSizes(orphans.filter((o) => result.deleted.includes(o.path)));
      setOutcome({
        tone: result.failed.length === 0 ? 'ok' : result.deleted.length > 0 ? 'warn' : 'error',
        text: result.deleted.length > 0
          ? `Deleted ${result.deleted.length} folder${result.deleted.length === 1 ? '' : 's'}, freeing about ${sizeLabel(freed)}.${result.failed.length > 0 ? ` ${result.failed.length} left alone:` : ''}`
          : `Nothing was deleted.${result.failed.length > 0 ? ` ${result.failed.length} left alone:` : ''}`,
        details: result.failed.map((f) => `${f.path}: ${f.error}`),
      });
      await onChanged();
    } catch (err) {
      setOutcome({ tone: 'error', text: err instanceof Error ? err.message : 'Could not delete the folders.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 overflow-hidden">
      <div className="px-5 py-4 flex items-center gap-3 flex-wrap border-b border-slate-700/60">
        <FolderX className="w-5 h-5 text-slate-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold text-slate-100">Leftover folders</h3>
          <p className="text-xs text-slate-400">
            Folders under the worktree root that no project’s git lists any more. Nothing in them is reachable from a branch.
          </p>
        </div>
        <ConfirmButton
          disabled={orphans.length === 0}
          busy={busy}
          tone="danger"
          label={<><Trash2 className="w-4 h-4" /> Delete all{orphans.length > 0 ? ` (${sizeLabel(size)})` : ''}</>}
          confirmLabel={`Delete ${orphans.length} folder${orphans.length === 1 ? '' : 's'}, freeing about ${sizeLabel(size)}? This can’t be undone.`}
          onConfirm={removeAll}
        />
      </div>
      {orphans.length === 0 ? (
        <p className="px-5 py-6 text-center text-sm text-slate-400">No leftover folders.</p>
      ) : (
        <ul className="divide-y divide-slate-700/40">
          {orphans.map((o) => (
            <li key={o.path} className="px-5 py-2 flex items-center gap-3 text-sm">
              <span className="min-w-0 flex-1 truncate font-mono text-slate-300" title={o.path}>{o.name}</span>
              <span className="tabular-nums text-slate-400">{o.sizeBytes != null ? formatBytes(o.sizeBytes) : '—'}</span>
            </li>
          ))}
        </ul>
      )}
      {outcome && <div className="px-5 pb-4 pt-3"><Outcome outcome={outcome} /></div>}
    </section>
  );
};

// ── Caches ────────────────────────────────────────────────────────────────────

const CachesCard: React.FC<CardActionProps> = ({ survey, onChanged, onVolume }) => {
  const [busyId, setBusyId] = useState<StorageCache['id'] | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome>(null);

  const clean = async (cache: StorageCache) => {
    const api = serverBridge()?.storage;
    if (!api) return;
    setBusyId(cache.id);
    try {
      const result = await api.cleanCache(cache.id);
      onVolume(result.volume);
      setOutcome({
        tone: 'ok',
        text: result.freedBytes != null
          ? `${cache.label}: freed ${formatBytes(result.freedBytes) || '0 B'}.`
          : `${cache.label}: cleaned.`,
      });
      await onChanged();
    } catch (err) {
      setOutcome({ tone: 'error', text: err instanceof Error ? err.message : `Could not clean ${cache.label}.` });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 overflow-hidden">
      <div className="px-5 py-4 flex items-center gap-3 border-b border-slate-700/60">
        <Package className="w-5 h-5 text-slate-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold text-slate-100">Caches</h3>
          <p className="text-xs text-slate-400">What the toolchains keep for reuse. Everything here is regenerated on demand.</p>
        </div>
      </div>
      <ul className="divide-y divide-slate-700/40">
        {survey.caches.map((c) => (
          <li key={c.id} className="px-5 py-3 flex items-center gap-3 flex-wrap text-sm">
            <div className="min-w-0 flex-1 basis-56">
              <span className="block text-slate-200">{c.label}</span>
              <span className="block text-xs text-slate-400">{c.description}</span>
              {c.path && <span className="block text-[11px] text-slate-600 font-mono truncate" title={c.path}>{c.path}</span>}
            </div>
            <span className="tabular-nums text-slate-300 w-20 text-right">
              {!c.present ? <span className="text-slate-600">absent</span> : c.sizeBytes != null ? formatBytes(c.sizeBytes) || '0 B' : '—'}
            </span>
            <button
              type="button"
              disabled={!c.cleanable || !c.present || busyId !== null}
              onClick={() => void clean(c)}
              className="inline-flex h-8 w-24 items-center justify-center gap-1.5 rounded-lg border border-slate-600 text-xs font-medium text-slate-200 hover:bg-slate-700/60 disabled:opacity-40 disabled:cursor-not-allowed"
              title={!c.cleanable ? 'Not cleaned by hand' : undefined}
            >
              {busyId === c.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
              {c.id === 'pnpm' ? 'Prune' : 'Clean'}
            </button>
          </li>
        ))}
      </ul>
      {outcome && <div className="px-5 pb-4 pt-3"><Outcome outcome={outcome} /></div>}
    </section>
  );
};

// ── Docker ────────────────────────────────────────────────────────────────────

const DockerCard: React.FC<CardActionProps> = ({ survey, onChanged, onVolume }) => {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ActionOutcome>(null);
  const docker = survey.docker;
  const reclaimable = docker ? docker.images.reclaimableBytes + docker.containers.reclaimableBytes + docker.buildCache.reclaimableBytes : 0;

  const prune = async () => {
    const api = serverBridge()?.storage;
    if (!api) return;
    setBusy(true);
    try {
      const result = await api.pruneDocker();
      onVolume(result.volume);
      setOutcome({ tone: 'ok', text: result.freedBytes != null ? `Docker reclaimed ${formatBytes(result.freedBytes) || '0 B'}.` : 'Docker pruned.' });
      await onChanged();
    } catch (err) {
      setOutcome({ tone: 'error', text: err instanceof Error ? err.message : 'Could not prune Docker.' });
    } finally {
      setBusy(false);
    }
  };

  const lines = docker
    ? [
      { label: 'Images', line: docker.images },
      { label: 'Containers', line: docker.containers },
      { label: 'Volumes', line: docker.volumes },
      { label: 'Build cache', line: docker.buildCache },
    ]
    : [];

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 overflow-hidden">
      <div className="px-5 py-4 flex items-center gap-3 flex-wrap border-b border-slate-700/60">
        <Box className="w-5 h-5 text-slate-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold text-slate-100">Docker</h3>
          <p className="text-xs text-slate-400">
            Pruning removes stopped containers, dangling images, unused networks and build cache. Volumes and tagged images stay.
          </p>
        </div>
        {docker && (
          <ConfirmButton
            disabled={reclaimable === 0}
            busy={busy}
            label={<><Trash2 className="w-4 h-4" /> Prune unused{reclaimable > 0 ? ` (up to ${formatBytes(reclaimable)})` : ''}</>}
            confirmLabel="Prune Docker’s stopped containers, dangling images and build cache?"
            onConfirm={prune}
          />
        )}
      </div>
      {!docker ? (
        <p className="px-5 py-6 text-center text-sm text-slate-400">Docker is not running on this server.</p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-xs font-semibold text-slate-400">
            <tr className="border-b border-slate-700/60">
              <th className="text-left px-5 py-2 font-medium">Kind</th>
              <th className="text-right px-2 py-2 font-medium">Total</th>
              <th className="text-right px-2 py-2 font-medium">Active</th>
              <th className="text-right px-2 py-2 font-medium">Size</th>
              <th className="text-right px-5 py-2 font-medium">Reclaimable</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700/40">
            {lines.map(({ label, line }) => (
              <tr key={label}>
                <td className="px-5 py-2 text-slate-200">{label}</td>
                <td className="px-2 py-2 text-right tabular-nums text-slate-400">{line.total}</td>
                <td className="px-2 py-2 text-right tabular-nums text-slate-400">{line.active}</td>
                <td className="px-2 py-2 text-right tabular-nums text-slate-300">{formatBytes(line.sizeBytes) || '0 B'}</td>
                <td className="px-5 py-2 text-right tabular-nums text-slate-300">{formatBytes(line.reclaimableBytes) || '0 B'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {outcome && <div className="px-5 pb-4 pt-3"><Outcome outcome={outcome} /></div>}
    </section>
  );
};
