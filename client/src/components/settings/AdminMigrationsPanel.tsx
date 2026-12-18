/**
 * AdminMigrationsPanel — operator UI for running manual SQL migrations
 * shipped in admin/migrations/.
 *
 * Lists every migration the server can see (pending and applied), shows a
 * read-only SQL preview before run, and applies a pending migration with
 * a confirmation step. Destructive on purpose: only owners/administrators
 * see the action buttons.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { StatusChip } from '../users/crmControls';
import { workspaceConnection } from '@runhq/ui';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Database,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type {
  AdminMigration,
  AdminMigrationContentResponse,
  ListAdminMigrationsResponse,
  RunAdminMigrationResponse,
} from '@runhq/server-protocol';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  details?: string;
}

async function apiFetch<T>(
  path: string,
  init?: RequestInit,
): Promise<ApiResponse<T>> {
  const conn = workspaceConnection();
  if (!conn) return { success: false, error: 'Not connected' };
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(conn.getHeaders())) headers.set(name, value);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  try {
    const res = await fetch(conn.buildUrl(path), { ...init, headers });
    const json = (await res.json().catch(() => ({}))) as ApiResponse<T>;
    if (!res.ok) {
      return {
        success: false,
        error: json.error ?? `HTTP ${res.status}`,
        code: json.code,
        details: json.details,
      };
    }
    return json;
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

function formatTimestamp(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString();
}

function StatusBadge({ migration }: { migration: AdminMigration }) {
  if (migration.appliedAt == null) return <StatusChip tone="warn">Pending</StatusChip>;
  if (!migration.contentMatches) return <StatusChip tone="bad">Applied — content drift</StatusChip>;
  return <StatusChip tone="good">Applied</StatusChip>;
}

export function AdminMigrationsPanel() {
  const [migrations, setMigrations] = useState<AdminMigration[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Preview modal state
  const [previewFilename, setPreviewFilename] = useState<string | null>(null);
  const [previewSql, setPreviewSql] = useState<string>('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Run-confirm + execution state
  const [runningFilename, setRunningFilename] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [runSuccessFilename, setRunSuccessFilename] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await apiFetch<ListAdminMigrationsResponse>('/api/admin/migrations');
    if (res.success && res.data) {
      setMigrations(res.data.migrations);
    } else {
      setLoadError(res.error ?? 'Failed to load migrations');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openPreview = useCallback(async (filename: string) => {
    setPreviewFilename(filename);
    setPreviewSql('');
    setPreviewError(null);
    setPreviewLoading(true);
    const res = await apiFetch<AdminMigrationContentResponse>(
      `/api/admin/migrations/${encodeURIComponent(filename)}`,
    );
    if (res.success && res.data) {
      setPreviewSql(res.data.sql);
    } else {
      setPreviewError(res.error ?? 'Failed to load SQL');
    }
    setPreviewLoading(false);
  }, []);

  const closePreview = useCallback(() => {
    setPreviewFilename(null);
    setPreviewSql('');
    setPreviewError(null);
  }, []);

  const runMigration = useCallback(
    async (filename: string) => {
      const ok = window.confirm(
        `Run migration "${filename}"?\n\n`
          + `This executes the SQL against this server's database. `
          + `Migrations are tracked and cannot be re-run, so make sure you `
          + `intend to apply this now.`,
      );
      if (!ok) return;

      setRunningFilename(filename);
      setRunError(null);
      setRunSuccessFilename(null);
      const res = await apiFetch<RunAdminMigrationResponse>(
        `/api/admin/migrations/${encodeURIComponent(filename)}/run`,
        { method: 'POST' },
      );
      setRunningFilename(null);
      if (res.success) {
        setRunSuccessFilename(filename);
        closePreview();
        await refresh();
      } else {
        setRunError(`Migration "${filename}" failed: ${res.error ?? 'unknown error'}`);
      }
    },
    [closePreview, refresh],
  );

  const pending = migrations.filter((m) => m.appliedAt == null);
  const applied = migrations.filter((m) => m.appliedAt != null);

  return (
    // The settings page names the section and says what it is for; this is its body.
    <div className="space-y-5">
      {loadError && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-rose-800/60 bg-rose-950/30 text-rose-200 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {runError && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-rose-800/60 bg-rose-950/30 text-rose-200 text-xs">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>{runError}</span>
        </div>
      )}

      {runSuccessFilename && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-emerald-800/60 bg-emerald-950/30 text-emerald-200 text-xs">
          <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>
            Migration <code className="font-mono">{runSuccessFilename}</code> applied successfully.
          </span>
        </div>
      )}

      <section className="rounded-xl border border-slate-700/70 bg-slate-800/50">
        <header className="flex min-h-[52px] flex-wrap items-center gap-2 border-b border-slate-700/70 px-5 py-2.5">
          <h3 className="text-[15px] font-semibold text-slate-100">Migrations</h3>
          <StatusChip tone={pending.length > 0 ? 'warn' : 'neutral'}>{pending.length} pending</StatusChip>
          <StatusChip tone="neutral">{applied.length} applied</StatusChip>
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-600 px-3 text-xs font-medium text-slate-200 hover:bg-slate-700/60 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </header>

        {loading && migrations.length === 0 ? (
          <div className="flex items-center gap-2 p-6 text-slate-400 text-sm">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading…
          </div>
        ) : migrations.length === 0 ? (
          <div className="p-6 text-slate-400 text-sm text-center">
            No migrations found.
          </div>
        ) : (
          <ul className="divide-y divide-slate-700/60">
            {migrations.map((m) => (
              <li
                key={m.filename}
                className="flex items-center gap-3 px-5 py-3"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <code className="text-sm text-slate-200 font-mono truncate">
                      {m.filename}
                    </code>
                    <StatusBadge migration={m} />
                  </div>
                  <div className="text-xs text-slate-400 mt-1">
                    {m.appliedAt != null ? (
                      <>
                        Applied {formatTimestamp(m.appliedAt)}
                        {m.appliedBy ? ` by ${m.appliedBy}` : ''}
                      </>
                    ) : (
                      <>SHA: <span className="font-mono">{m.contentSha256.slice(0, 12)}</span></>
                    )}
                  </div>
                </div>

                <button
                  onClick={() => openPreview(m.filename)}
                  className="inline-flex h-8 items-center rounded-lg px-2 text-xs font-medium text-slate-300 hover:bg-slate-700/60 hover:text-slate-100"
                >
                  View SQL
                </button>

                {m.appliedAt == null && (
                  <button
                    onClick={() => runMigration(m.filename)}
                    disabled={runningFilename === m.filename}
                    className="inline-flex h-8 items-center gap-1 rounded-lg bg-amber-300 px-3 text-xs font-semibold text-slate-950 hover:bg-amber-200 disabled:opacity-60"
                  >
                    {runningFilename === m.filename ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin" /> Running…
                      </>
                    ) : (
                      <>
                        <Play className="w-3 h-3" /> Run
                      </>
                    )}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {previewFilename && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={closePreview}
        >
          <div
            className="bg-slate-900 border border-slate-700 rounded-xl w-full max-w-3xl max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex items-center justify-between px-4 py-3 border-b border-slate-700">
              <h3 className="text-sm font-medium text-slate-200 font-mono truncate">
                {previewFilename}
              </h3>
              <button
                onClick={closePreview}
                className="text-slate-400 hover:text-white text-xl leading-none"
              >
                ×
              </button>
            </header>
            <div className="flex-1 overflow-auto p-4">
              {previewLoading ? (
                <div className="flex items-center gap-2 text-slate-400 text-sm">
                  <Loader2 className="w-4 h-4 animate-spin" /> Loading SQL…
                </div>
              ) : previewError ? (
                <div className="text-red-400 text-sm">{previewError}</div>
              ) : (
                <pre className="text-xs text-slate-300 font-mono whitespace-pre-wrap break-words">
                  {previewSql}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminMigrationsPanel;
