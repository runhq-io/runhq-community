import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Bot, Folder, GitBranch, Globe, Loader2, RotateCw, Settings, Terminal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Channel, ProjectTabEntry } from '@runhq/server-protocol';
import { useAppStore, useServerStatusStore } from '@runhq/ui';
import { TerminalViewport } from './TerminalViewport';
import { BrowserPane } from './BrowserPane';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { resolvePreviewStartups } from '../lib/resolvePreviewCommands';

type TerminalSessionEntry = {
  instanceId: string;
  commandId?: string;
  label?: string;
};

type ClaudeSessionEntry = {
  instanceId: string;
  label?: string;
  /** The durable `claude` conversation the process is attached to. */
  claudeSessionId?: string | null;
};

/** Intrinsic (non-deletable) tab entry — folder/activity. */
type IntrinsicTabEntry = Extract<ProjectTabEntry, { type: 'folder' | 'activity' | 'repository' }>;

/** Display row for the unified sub-header. */
type DisplayEntry =
  | { kind: 'intrinsic'; id: string; tabType: 'folder' | 'activity' | 'repository'; entry: IntrinsicTabEntry }
  | { kind: 'browser';  id: string; name?: string; url: string;       isAdHoc: boolean }
  | { kind: 'terminal'; id: string; name?: string; instanceId: string; isAdHoc: boolean }
  | { kind: 'claude';   id: string; name?: string; instanceId: string; claudeSessionId?: string | null; isAdHoc: boolean };

function safeHostname(raw: string): string {
  try {
    const u = new URL(raw.startsWith('http') ? raw : `http://${raw}`);
    return u.host;
  } catch {
    return '';
  }
}

function makeAdHocId(): string {
  const c = (typeof crypto !== 'undefined' ? crypto : undefined) as Crypto | undefined;
  return c?.randomUUID
    ? c.randomUUID()
    : `adhoc_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

const AddStartupButton: React.FC<{
  onAddTerminal: () => void;
  onAddBrowser: (url: string) => void;
  onAddClaudeCode?: () => void;
}> = ({ onAddTerminal, onAddBrowser, onAddClaudeCode }) => {
  const [open, setOpen] = useState(false);
  const [browserMode, setBrowserMode] = useState(false);
  const [url, setUrl] = useState('');

  // Click-outside / esc dismiss
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => { setOpen((v) => !v); setBrowserMode(false); setUrl(''); }}
        className="px-2 py-1 rounded text-xs text-slate-400 hover:text-white hover:bg-slate-700/50"
        aria-label="Add tab"
      >
        +
      </button>
      {open && (
        <div className="absolute z-20 mt-1 left-0 bg-slate-800 border border-slate-700 rounded-lg shadow-lg overflow-hidden min-w-[160px]">
          {!browserMode ? (
            <>
              <button
                type="button"
                onClick={() => { onAddTerminal(); setOpen(false); }}
                className="flex items-center gap-2 w-full px-3 py-2 text-sm text-slate-200 hover:bg-slate-700"
              >
                <Terminal className="w-3.5 h-3.5" /> Add terminal
              </button>
              <button
                type="button"
                onClick={() => setBrowserMode(true)}
                className="flex items-center gap-2 w-full px-3 py-2 text-sm text-slate-200 hover:bg-slate-700"
              >
                <Globe className="w-3.5 h-3.5" /> Add browser
              </button>
              {onAddClaudeCode && (
                <button
                  type="button"
                  onClick={() => { onAddClaudeCode(); setOpen(false); }}
                  className="flex items-center gap-2 w-full px-3 py-2 text-sm text-slate-200 hover:bg-slate-700"
                >
                  <Bot className="w-3.5 h-3.5 text-violet-400" /> Add Claude Code
                </button>
              )}
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = url.trim();
                if (trimmed === '') return;
                onAddBrowser(trimmed);
                setOpen(false);
              }}
              className="p-2 flex flex-col gap-2"
            >
              <input
                autoFocus
                type="text"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://localhost:3000"
                className="w-56 px-2 py-1 bg-slate-900 border border-slate-700 rounded text-xs text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none font-mono"
              />
              <div className="flex gap-1 justify-end">
                <button type="button" onClick={() => setBrowserMode(false)} className="px-2 py-1 text-xs text-slate-400 hover:text-white">Cancel</button>
                <button type="submit" className="px-2 py-1 text-xs text-slate-950 bg-blue-300 rounded hover:bg-blue-200">Open</button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
};

export interface WorkspaceTabsProps {
  /** Server-side id that owns ephemeral terminal/browser instances. */
  ownerId: string;
  /** Ordered persisted tabs. Index 0 is the default-selected tab. */
  tabs: ProjectTabEntry[];
  /** Render intrinsic (folder/activity) tab content by entry. */
  renderIntrinsic: (entry: IntrinsicTabEntry) => React.ReactNode;
  /**
   * Extra owner-specific signal OR-ed into `hasStartCommand` (passed to
   * `BrowserPane`). The channel-backed `PreviewView` supplies
   * `channel.agentConfig.startingCommand` here so its observable behavior is
   * unchanged; project callers leave it undefined.
   */
  extraHasStartCommand?: boolean;
  isAdmin?: boolean;
  /**
   * When supplied, the `+` button stops opening the ad-hoc terminal/browser
   * dropdown (those tabs were ephemeral and never persisted — the button felt
   * broken) and instead invokes this to take the user to where tabs are truly
   * configured. The project workspace passes a callback that deep-links to
   * Project Settings → Tabs. Channel-backed callers omit it and keep the
   * original dropdown.
   */
  onConfigureTabs?: () => void;
}

/**
 * Prop-driven workspace tab engine.
 *
 * Generalizes the original channel-backed `PreviewView`:
 *   - all ephemeral instance/terminal scoping is anchored on `ownerId`
 *     (was `channel.id`),
 *   - the persisted tab source is the ordered `tabs` prop (was the resolved
 *     preview-startup list),
 *   - `folder`/`activity` intrinsic tabs are rendered via `renderIntrinsic`
 *     and are NOT closable.
 *
 * Ad-hoc browsers and ad-hoc/stray terminals remain session-scoped (not
 * persisted) with exactly the original lifecycle.
 */
export const WorkspaceTabs: React.FC<WorkspaceTabsProps> = ({
  ownerId,
  tabs,
  renderIntrinsic,
  extraHasStartCommand,
  onConfigureTabs,
}) => {
  const { t } = useTranslation('chat');
  const { t: tCh } = useTranslation('channels');

  // Persisted browser/terminal tabs, in their original (global) order. Used by
  // the terminal reconcile/key logic exactly as the resolved preview-startup
  // list was before. The full ordered `tabs` (incl. folder/activity) drives the
  // displayed tab list below.
  const persistedEntries = useMemo(
    () => tabs.filter((tb) => tb.type === 'browser' || tb.type === 'terminal'),
    [tabs],
  );

  const [adHocBrowsers, setAdHocBrowsers] = useState<
    Array<{ id: string; type: 'browser'; name?: string; url: string }>
  >([]);

  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  const [terminalSessions, setTerminalSessions] = useState<TerminalSessionEntry[]>([]);
  const [claudeSessions, setClaudeSessions] = useState<ClaudeSessionEntry[]>([]);
  const [instancesBootstrapped, setInstancesBootstrapped] = useState(false);

  const claudeCodeEnabled = useServerStatusStore((s) => s.features.claudeCodeTab === true);

  // Ref mirror of terminalSessions for the long-lived retry effect inside BrowserPane.
  const terminalSessionsRef = useRef<TerminalSessionEntry[]>([]);
  useEffect(() => {
    terminalSessionsRef.current = terminalSessions;
  }, [terminalSessions]);

  const hasStartCommand =
    persistedEntries.some((e) => e.type === 'terminal') || !!extraHasStartCommand;

  const [isRestarting, setIsRestarting] = useState(false);
  // Bumped after a successful restart so every mounted BrowserPane reloads its
  // iframe (the panes' 502 auto-retry handles waiting for the dev server).
  const [restartNonce, setRestartNonce] = useState(0);

  // Restart all preview-tagged terminal sessions for this owner. Sessions
  // tagged with a `commandId` correspond to configured start commands; killing
  // them and triggering reconcile respawns them.
  const restartPreview = useCallback(async () => {
    if (isRestarting) return;
    setIsRestarting(true);
    try {
      const srv = window.server as any;
      const sessions = terminalSessionsRef.current ?? [];
      const previewSessions = sessions.filter((s) => s.commandId !== undefined);
      await Promise.all(
        previewSessions.map((s) =>
          srv?.instance?.close?.(ownerId, s.instanceId).catch(() => undefined),
        ),
      );
      await srv?.instance?.create?.(ownerId, 'terminal', { reconcile: true })
        .catch((err: unknown) => {
          console.error('[WorkspaceTabs] Reconcile after restart failed:', err);
        });
      setRestartNonce((n) => n + 1);
    } finally {
      setIsRestarting(false);
    }
  }, [ownerId, isRestarting]);

  // Bootstrap (per owner): load existing sessions and subscribe to instance
  // events. Keyed on `ownerId` — when the owner changes (e.g. the project's
  // files channel hydrates and ProjectWorkspaceView flips ownerId from
  // project.id to the files-channel id) React tears down the previous owner's
  // subscription via this effect's cleanup and re-runs it for the new owner.
  // The `cancelled` flag + unsub cleanup below make that transition safe and
  // idempotent (StrictMode double-invoke included); there is intentionally NO
  // run-once latch — a latch would block the re-bootstrap and strand the new
  // owner's terminal forever on "Connecting to terminal…".
  useEffect(() => {
    setInstancesBootstrapped(false);
    let cancelled = false;

    const agentId = ownerId;

    const applyInstances = (instances: any[]) => {
      const terminals = (instances || [])
        .filter((i: any) => i.modalityType === 'terminal')
        .map((i: any) => ({
          instanceId: i.instanceId,
          commandId: i.commandId,
          label: i.label,
        }));
      const claudes = (instances || [])
        .filter((i: any) => i.modalityType === 'claude-code')
        .map((i: any) => ({
          instanceId: i.instanceId,
          label: i.label,
          claudeSessionId: i.state?.claudeSessionId ?? null,
        }));
      if (cancelled) return;
      setTerminalSessions(terminals);
      setClaudeSessions(claudes);
    };

    window.server?.instance?.getAll(agentId).then(applyInstances).catch((err: unknown) => {
      console.error('[WorkspaceTabs] Failed to load instances:', err);
    }).finally(() => {
      if (!cancelled) setInstancesBootstrapped(true);
    });

    const unsubCreated = window.server?.instance?.onCreated(({ agentId: aid, instance }: any) => {
      if (aid !== agentId) return;
      if (instance.modalityType === 'terminal') {
        setTerminalSessions((prev) => {
          if (prev.some((s) => s.instanceId === instance.instanceId)) return prev;
          return [
            ...prev,
            {
              instanceId: instance.instanceId,
              commandId: instance.commandId,
              label: instance.label,
            },
          ];
        });
      } else if (instance.modalityType === 'claude-code') {
        setClaudeSessions((prev) => {
          if (prev.some((s) => s.instanceId === instance.instanceId)) return prev;
          return [
            ...prev,
            {
              instanceId: instance.instanceId,
              label: instance.label,
              claudeSessionId: instance.state?.claudeSessionId ?? null,
            },
          ];
        });
      }
    });

    const unsubClosed = window.server?.instance?.onClosed?.(({ agentId: aid, instanceId }: any) => {
      if (aid !== agentId) return;
      setTerminalSessions((prev) => prev.filter((s) => s.instanceId !== instanceId));
      setClaudeSessions((prev) => prev.filter((s) => s.instanceId !== instanceId));
    });

    return () => {
      cancelled = true;
      unsubCreated?.();
      unsubClosed?.();
    };
  }, [ownerId]);

  // Reconcile when the configured terminal command set changes.
  // Server-side reconcile is idempotent — existing sessions tagged with a commandId
  // are adopted; only missing commands spawn.
  const terminalCommandIdsKey = useMemo(
    () => persistedEntries.filter((e) => e.type === 'terminal').map((e) => e.id).join(','),
    [persistedEntries],
  );
  useEffect(() => {
    if (!instancesBootstrapped) return;
    const agentId = ownerId;
    window.server?.instance?.create?.(agentId, 'terminal', {
      reconcile: true,
      ensureOne: true,
    }).catch((err: unknown) => {
      console.error('[WorkspaceTabs] Reconcile failed:', err);
    });
  }, [ownerId, terminalCommandIdsKey, instancesBootstrapped]);

  const closeTerminalTab = useCallback(async (instanceId: string) => {
    const srv = window.server as any;
    try {
      await srv?.instance?.close?.(ownerId, instanceId);
    } catch {
      /* instance.close emits closed on failure; state will update via event stream */
    }
    try {
      await srv?.instance?.create?.(ownerId, 'terminal', { reconcile: true });
    } catch {
      /* swallow */
    }
  }, [ownerId]);

  const addBlankTerminal = useCallback(async () => {
    const srv = window.server as any;
    try {
      const result = await srv?.instance?.create?.(ownerId, 'terminal', {});
      if (result?.instanceId) {
        // Optimistic insert: ensures the new ad-hoc terminal is in `allEntries`
        // before we set it active, so the default-active effect doesn't reset us.
        // The onCreated event will later be a no-op (de-duped by instanceId).
        setTerminalSessions((prev) => {
          if (prev.some((s) => s.instanceId === result.instanceId)) return prev;
          return [
            ...prev,
            { instanceId: result.instanceId, commandId: undefined, label: undefined },
          ];
        });
        setActiveEntryId(result.instanceId);
      }
    } catch (err) {
      console.error('[WorkspaceTabs] Failed to create terminal:', err);
    }
  }, [ownerId]);

  const addClaudeCodeTab = useCallback(async () => {
    const srv = window.server as any;
    try {
      const result = await srv?.instance?.create?.(ownerId, 'claude-code', {});
      if (result?.instanceId) {
        setClaudeSessions((prev) =>
          prev.some((s) => s.instanceId === result.instanceId)
            ? prev
            : [...prev, { instanceId: result.instanceId, label: 'Claude Code' }],
        );
        setActiveEntryId(result.instanceId);
      } else if (result?.error) {
        console.error('[WorkspaceTabs] Failed to create Claude Code session:', result.error);
      }
    } catch (err) {
      console.error('[WorkspaceTabs] Failed to create Claude Code session:', err);
    }
  }, [ownerId]);

  // Open a terminal and run `claude setup-token` so the user can complete the
  // one-time Claude login; the resulting creds persist on the volume and unlock
  // every Claude Code tab.
  const openClaudeLogin = useCallback(async () => {
    const srv = window.server as any;
    try {
      const result = await srv?.instance?.create?.(ownerId, 'terminal', {});
      if (result?.instanceId) {
        setTerminalSessions((prev) =>
          prev.some((s) => s.instanceId === result.instanceId)
            ? prev
            : [...prev, { instanceId: result.instanceId, commandId: undefined, label: 'Claude login' }],
        );
        setActiveEntryId(result.instanceId);
        setTimeout(() => {
          srv?.terminal?.sendInput?.(result.instanceId, 'claude setup-token\r');
        }, 800);
      }
    } catch (err) {
      console.error('[WorkspaceTabs] Failed to open Claude login terminal:', err);
    }
  }, [ownerId]);

  const restartClaudeSession = useCallback(async (deadInstanceId: string) => {
    const srv = window.server as any;
    try {
      await srv?.instance?.close?.(ownerId, deadInstanceId).catch(() => undefined);
    } catch { /* event stream reconciles */ }
    await addClaudeCodeTab();
  }, [ownerId, addClaudeCodeTab]);

  // Derive the unified display list by walking the ordered `tabs` source:
  // intrinsic (folder/activity) and persisted browser/terminal entries in
  // their declared order (with terminal instances attached when running) →
  // stray ad-hoc terminals → ad-hoc browsers.
  //
  // For the channel-backed `PreviewView`, `tabs` carries only browser/terminal
  // entries in resolver order, so the output is identical to before.
  const allEntries = useMemo<DisplayEntry[]>(() => {
    const out: DisplayEntry[] = [];
    const persistedTerminalIds = new Set(
      persistedEntries.filter((e) => e.type === 'terminal').map((e) => e.id),
    );

    for (const e of tabs) {
      if (e.type === 'folder' || e.type === 'activity' || e.type === 'repository') {
        out.push({ kind: 'intrinsic', id: e.id, tabType: e.type, entry: e });
      } else if (e.type === 'browser') {
        out.push({ kind: 'browser', id: e.id, name: e.name, url: e.url, isAdHoc: false });
      } else {
        const sess = terminalSessions.find((s) => s.commandId === e.id);
        out.push({
          kind: 'terminal',
          id: e.id,
          name: e.name ?? sess?.label,
          instanceId: sess?.instanceId ?? '',
          isAdHoc: false,
        });
      }
    }

    for (const sess of terminalSessions) {
      if (sess.commandId && persistedTerminalIds.has(sess.commandId)) continue;
      out.push({
        kind: 'terminal',
        id: sess.instanceId,
        name: sess.label,
        instanceId: sess.instanceId,
        isAdHoc: true,
      });
    }

    for (const b of adHocBrowsers) {
      out.push({ kind: 'browser', id: b.id, name: b.name, url: b.url, isAdHoc: true });
    }

    // Claude Code sessions — always ad-hoc (user-spawned), like blank terminals.
    for (const cc of claudeSessions) {
      out.push({
        kind: 'claude',
        id: cc.instanceId,
        name: cc.label,
        instanceId: cc.instanceId,
        claudeSessionId: cc.claudeSessionId ?? null,
        isAdHoc: true,
      });
    }

    return out;
  }, [tabs, persistedEntries, terminalSessions, adHocBrowsers, claudeSessions]);

  // Default-active: first entry on mount. Re-pick if active id disappears.
  useEffect(() => {
    if (!activeEntryId || !allEntries.some((e) => e.id === activeEntryId)) {
      setActiveEntryId(allEntries[0]?.id ?? null);
    }
  }, [allEntries, activeEntryId]);

  return (
    <>
      {/* Unified sub-header: one row mixing intrinsic + browser + terminal entries */}
      <div className="flex items-center gap-1 px-2 py-1 bg-slate-800 border-b border-slate-700 shrink-0 overflow-x-auto">
        {allEntries.map((e, idx) => {
          const isActive = e.id === activeEntryId;
          let label: string;
          let Icon: typeof Globe;
          if (e.kind === 'intrinsic') {
            label = e.tabType === 'folder' ? t('tabFolder') : e.tabType === 'activity' ? t('tabActivity') : 'Repository';
            Icon = e.tabType === 'folder' ? Folder : e.tabType === 'activity' ? Activity : GitBranch;
          } else {
            const fallbackLabel = e.kind === 'browser'
              ? safeHostname(e.url) || `Browser ${idx + 1}`
              : e.kind === 'claude'
                ? 'Claude Code'
                : `${t('tabTerminal')} ${idx + 1}`;
            label = (e.name && e.name.trim()) ? e.name : fallbackLabel;
            Icon = e.kind === 'browser' ? Globe : e.kind === 'claude' ? Bot : Terminal;
          }
          return (
            <div
              key={e.id}
              onClick={() => setActiveEntryId(e.id)}
              title={label}
              className={`group flex items-center gap-1 px-2 py-1 rounded text-xs font-medium cursor-pointer shrink-0 ${
                isActive ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-700/50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span className="max-w-[160px] truncate">{label}</span>
              {e.kind !== 'intrinsic' && e.isAdHoc && (
                <button
                  type="button"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (e.kind === 'terminal') {
                      closeTerminalTab(e.instanceId);
                    } else if (e.kind === 'claude') {
                      const srv = window.server as any;
                      srv?.instance?.close?.(ownerId, e.instanceId).catch(() => undefined);
                      setClaudeSessions((cur) => cur.filter((s) => s.instanceId !== e.instanceId));
                      if (activeEntryId === e.id) setActiveEntryId(null);
                    } else {
                      setAdHocBrowsers((cur) => cur.filter((b) => b.id !== e.id));
                      if (activeEntryId === e.id) setActiveEntryId(null);
                    }
                  }}
                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-slate-600 transition-opacity"
                  aria-label={tCh('removeStartCommand')}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })}
        {onConfigureTabs ? (
          <button
            type="button"
            onClick={onConfigureTabs}
            className="shrink-0 px-2 py-1 rounded text-xs text-slate-400 hover:text-white hover:bg-slate-700/50"
            aria-label="Add tab"
          >
            +
          </button>
        ) : (
          <AddStartupButton
            onAddTerminal={() => addBlankTerminal()}
            onAddBrowser={(url) => {
              const id = makeAdHocId();
              setAdHocBrowsers((cur) => [...cur, { id, type: 'browser', url }]);
              setActiveEntryId(id);
            }}
            onAddClaudeCode={claudeCodeEnabled ? () => addClaudeCodeTab() : undefined}
          />
        )}
        {hasStartCommand && (
          <button
            type="button"
            onClick={restartPreview}
            disabled={isRestarting}
            className="ml-auto flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium text-slate-400 hover:text-white hover:bg-slate-700/50 shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
            title={isRestarting ? t('restartingPreview') : t('restartPreview')}
            aria-label={t('restartPreview')}
          >
            {isRestarting ? (
              <Loader2 className="w-3.5 h-3.5 text-amber-400 animate-spin" />
            ) : (
              <RotateCw className="w-3.5 h-3.5" />
            )}
            <span>{t('restart')}</span>
          </button>
        )}
      </div>

      {/* Content area: one mounted pane per entry, hidden when not active. */}
      <div className="flex-1 min-h-0 relative">
        {allEntries.length === 0 && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-900 text-slate-500">
            {/*
              Project previews are configured in Project Settings → Preview —
              the same place the `+` button deep-links to — so say so and go
              there. Channel-backed callers pass no callback and keep the
              channel-settings sentence.
            */}
            <p className="text-sm">{t(onConfigureTabs ? 'previewEmptyStateProject' : 'previewEmptyState')}</p>
            {onConfigureTabs && (
              <button
                type="button"
                onClick={onConfigureTabs}
                className="inline-flex items-center gap-1.5 rounded border border-blue-500/30 bg-blue-500/10 px-3 py-1.5 text-sm text-blue-300 transition-colors hover:bg-blue-500/20"
              >
                <Settings className="w-4 h-4" />
                {t('previewEmptyStateConfigure')}
              </button>
            )}
          </div>
        )}
        {allEntries.map((e) => {
          const isActive = e.id === activeEntryId;
          if (e.kind === 'intrinsic') {
            return (
              <div key={e.id} className={`absolute inset-0 ${isActive ? '' : 'hidden'}`}>
                {renderIntrinsic(e.entry)}
              </div>
            );
          }
          if (e.kind === 'browser') {
            return (
              <div key={e.id} className={`absolute inset-0 ${isActive ? '' : 'hidden'}`}>
                <BrowserPane
                  entryId={e.id}
                  homeUrl={e.url}
                  channelId={ownerId}
                  hasStartCommand={hasStartCommand}
                  terminalSessionsRef={terminalSessionsRef}
                  restartNonce={restartNonce}
                />
              </div>
            );
          }
          if (e.kind === 'claude') {
            return (
              <div key={e.id} className={`absolute inset-0 ${isActive ? '' : 'hidden'}`}>
                <ClaudeCodeViewport
                  instanceId={e.instanceId}
                  isActive={isActive}
                  onLogin={openClaudeLogin}
                  onRestart={() => restartClaudeSession(e.instanceId)}
                />
              </div>
            );
          }
          return (
            <div key={e.id} className={`absolute inset-0 ${isActive ? '' : 'hidden'}`}>
              {e.instanceId ? (
                <TerminalViewport terminalId={e.instanceId} isActive={isActive} />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-slate-900 text-slate-500 text-sm">
                  {t('connectingToTerminal')}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
};

/**
 * Channel-backed preview view. Renders the channel header, then delegates the
 * tab strip + content area to the generalized {@link WorkspaceTabs} engine.
 *
 * Observable behavior for the channel case is unchanged: the same DOM tree
 * (single `h-full flex flex-col` with header + sub-header + content), the same
 * tabs (resolved preview-startup entries — browser/terminal only, no
 * folder/activity), the same default selection, ad-hoc/stray lifecycle, and
 * the same instance scoping via `channel.id`.
 */
export const PreviewView: React.FC<{ channel: Channel; isAdmin?: boolean }> = ({ channel, isAdmin }) => {

  // Resolved preview startups are structurally `ProjectTabEntry` values
  // (browser/terminal only — never folder/activity).
  const tabs = useMemo<ProjectTabEntry[]>(
    () => resolvePreviewStartups(channel),
    [channel],
  );

  return (
    <div className="h-full flex flex-col">
      {/* Channel header — no top-level Browser/Terminal toggle anymore */}
      <div className="h-12 px-2 lg:px-4 pr-28 lg:pr-40 border-b border-slate-700 flex items-center gap-2 min-w-0 shrink-0">
        <Globe className="w-5 h-5 text-slate-400 shrink-0" />
        <h2 className="text-sm font-semibold text-white shrink-0">{channel.name}</h2>
        {isAdmin && (
          <button onClick={() => useAppStore.getState().setCurrentPage('channel-settings')}
            className="p-1.5 hover:bg-slate-700 rounded transition-colors ml-1 shrink-0" title="Channel settings">
            <Settings className="w-4 h-4 text-slate-400" />
          </button>
        )}
        {channel.description && (
          <>
            <div className="w-px h-5 bg-slate-700 shrink-0" />
            <span className="text-xs text-slate-500 truncate">{channel.description}</span>
          </>
        )}
      </div>

      <WorkspaceTabs
        ownerId={channel.id}
        tabs={tabs}
        isAdmin={isAdmin}
        extraHasStartCommand={!!channel.agentConfig?.startingCommand}
        renderIntrinsic={() => null}
      />
    </div>
  );
};

export default PreviewView;
