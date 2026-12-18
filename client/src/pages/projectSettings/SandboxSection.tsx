import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader, Plus, Search, Trash2, X } from 'lucide-react';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { INPUT, Select, SwitchRow } from '../../components/settings/settingsForm';
import { EditorButton, StatusChip } from '../../components/users/crmControls';
import type {
  SandboxScanSuggestion,
  SandboxStateDTO,
} from '../../types/sandbox';

/**
 * Per-project filesystem sandbox settings.
 *
 * Lets a project admin toggle the sandbox, mark the project trusted (which
 * fully disables the sandbox — required for Docker-using projects), edit the
 * allowlist of host folders the project's jobs can read or write, and run the
 * migration scanner to surface paths that likely need to be allowlisted (e.g.
 * `~/.ssh` for SSH git remotes).
 *
 * All state-mutation calls require `manage_project` permission server-side.
 * This component shows server errors verbatim — gating UI on permissions is
 * intentionally left to the server's response (the section itself is visible
 * to anyone who can reach the settings page).
 *
 * Two cards: the two switches, with what they add up to said once in the
 * header (Sandboxed / Off / Trusted); then, while the sandbox is on, the
 * folders it lets through — with Scan as that card's one action.
 */

// Paths that surface a stronger "credential" confirm on add. Mirrored from the
// server-side denylist + tier-3 heuristics so the UI flags risky additions
// before the round-trip. The server still validates these — this is just to
// make the user pause before allowlisting `~/.ssh`, `~/.aws`, etc.
const CREDENTIAL_PATH_RX = /\.(ssh|aws|gnupg|netrc|docker)(\/|$)|\.config\/(gh|gcloud|kube)(\/|$)/;
const FILESYSTEM_ROOT_PATHS = new Set(['/', '/home', '~']);

interface SandboxSectionProps {
  projectId: string;
}

export const SandboxSection: React.FC<SandboxSectionProps> = ({ projectId }) => {
  const [state, setState] = useState<SandboxStateDTO | null>(null);
  const [suggestions, setSuggestions] = useState<SandboxScanSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newPath, setNewPath] = useState('');
  const [newMode, setNewMode] = useState<'ro' | 'rw'>('ro');

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const data = await window.server.sandbox.getState(projectId);
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live updates: when another tab toggles the sandbox the server emits
  // `project:sandbox-changed` over the websocket. Apply only when the change
  // matches the project we're viewing.
  useEffect(() => {
    const unsub = window.server.sandbox.onChanged((next) => {
      if (next?.projectId === projectId) setState(next);
    });
    return unsub;
  }, [projectId]);

  const setFlags = async (flags: { enabled?: boolean; trusted?: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.server.sandbox.setFlags(projectId, flags);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleEnabledToggle = async (enabled: boolean) => {
    await setFlags({ enabled });
  };

  const handleTrustedToggle = async (trusted: boolean) => {
    if (trusted) {
      const ok = window.confirm(
        'Marking this project as Trusted disables the sandbox entirely.\n\n' +
        "The project's jobs and terminals will have full filesystem access. " +
        'A compromised dependency could read or modify any file the server can.\n\n' +
        'Continue?',
      );
      if (!ok) return;
    }
    await setFlags({ trusted });
  };

  const runScan = async () => {
    setScanning(true);
    setError(null);
    try {
      const result = await window.server.sandbox.scan(projectId);
      setSuggestions(result.suggestions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const addEntry = async (
    hostPath: string,
    options: { mode?: 'ro' | 'rw'; tier?: 2 | 3; sandboxPath?: string } = {},
  ) => {
    const trimmed = hostPath.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('/')) {
      setError('Path must be absolute (start with "/").');
      return;
    }

    const mode = options.mode ?? newMode;
    const sandboxPath = options.sandboxPath ?? trimmed;

    if (FILESYSTEM_ROOT_PATHS.has(trimmed)) {
      const ok = window.confirm(
        `Add "${trimmed}"?\n\n` +
        'This grants the project access to your entire filesystem or home directory. ' +
        'The sandbox provides essentially no protection for this project.\n\n' +
        'Are you sure?',
      );
      if (!ok) return;
    } else if (CREDENTIAL_PATH_RX.test(trimmed)) {
      const ok = window.confirm(
        `Add "${trimmed}"?\n\n` +
        "This allows the project's jobs to read these credentials. If a " +
        'dependency in this project is compromised, it can exfiltrate them.\n\n' +
        'Continue?',
      );
      if (!ok) return;
    }

    // Default tier:
    //   tier 2 = "low-sensitivity dotfile" (.gitconfig, .bashrc, etc.)
    //   tier 3 = anything else, including credentials
    // The server rebinds tier from `options.tier` if the suggestion specified one.
    const tier = options.tier ?? 3;

    setBusy(true);
    setError(null);
    try {
      await window.server.sandbox.addAllowlistEntry(projectId, {
        hostPath: trimmed,
        sandboxPath,
        mode,
        tier,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const removeEntry = async (entryId: number) => {
    setBusy(true);
    setError(null);
    try {
      await window.server.sandbox.removeAllowlistEntry(projectId, entryId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-slate-400">
        <Loader className="h-4 w-4 animate-spin" />
        Loading sandbox settings…
      </div>
    );
  }

  if (!state) {
    return (
      <p className="rounded-xl border border-rose-800/60 bg-rose-950/40 px-5 py-3.5 text-sm text-rose-300" role="alert">
        Couldn&rsquo;t load the sandbox{error ? `: ${error}` : '.'}
      </p>
    );
  }

  const status = state.trusted
    ? <StatusChip tone="warn">Trusted — no sandbox</StatusChip>
    : state.enabled && state.hostCapable === false
      ? <StatusChip tone="bad">Can’t start</StatusChip>
      : state.enabled
        ? <StatusChip tone="good">Sandboxed</StatusChip>
      : <StatusChip tone="neutral">Off</StatusChip>;

  return (
    <div className={SECTIONS}>
      {error && (
        <p className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-300" role="alert">{error}</p>
      )}

      {/*
        The host's real confinement capability. This used to be invisible: on a host
        where bubblewrap can't confine, an enabled sandbox silently ran UNCONFINED
        and the switch below still showed as on. Spawns now fail closed instead, so
        the page has to explain why terminals are refusing to start.
      */}
      {state.hostCapable === false && !state.trusted && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-800/60 bg-rose-950/40 px-5 py-3.5 text-sm text-rose-200" role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" aria-hidden />
          <p>
            <span className="font-semibold">This host can&rsquo;t sandbox</span> (bubblewrap is missing).{' '}
            {state.enabled
              ? 'Jobs and terminals won’t start until you install bubblewrap or mark the project Trusted.'
              : 'Turning the sandbox on here would stop jobs and terminals from starting.'}
          </p>
        </div>
      )}

      <SettingsSection title="Jobs and terminals" badge={status}>
        <SwitchRow
          label="Sandbox"
          hint="Only the project folder and the folders below. Secret files are hidden from agents."
          on={state.enabled}
          disabled={state.trusted || busy}
          onToggle={(next) => void handleEnabledToggle(next)}
        />
        <SwitchRow
          label="Trusted project"
          hint="No sandbox at all — needed if the project uses Docker."
          on={state.trusted}
          disabled={busy}
          onToggle={(next) => void handleTrustedToggle(next)}
        />
      </SettingsSection>

      {state.enabled && !state.trusted && (
        <SettingsSection
          title="Allowed folders"
          action={
            <EditorButton onClick={() => void runScan()} disabled={scanning} busy={scanning}>
              {!scanning && <Search className="h-3.5 w-3.5" />}
              {scanning ? 'Scanning…' : 'Scan project'}
            </EditorButton>
          }
        >
          {suggestions.length > 0 && (
            <div className="rounded-lg border border-blue-800/60 bg-blue-950/40 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-blue-200">Found by the scan</span>
                <button
                  type="button"
                  onClick={() => setSuggestions([])}
                  className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
                  aria-label="Dismiss suggestions"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <ul className="mt-1.5 space-y-2.5">
                {suggestions.map((s, i) => (
                  <li key={`${s.kind}-${i}`} className="text-xs text-slate-300">
                    <p>{s.message}</p>
                    {s.suggestedEntry && (
                      <EditorButton
                        className="mt-2"
                        onClick={() => {
                          const e = s.suggestedEntry!;
                          void addEntry(e.hostPath, {
                            mode: e.mode,
                            tier: e.tier,
                            sandboxPath: e.sandboxPath,
                          });
                        }}
                        disabled={busy}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add {s.suggestedEntry.hostPath}
                      </EditorButton>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {state.allowlist.length === 0 ? (
            <p className="text-sm text-slate-400">Only the project folder. Scan to find what else it needs.</p>
          ) : (
            <ul className="divide-y divide-slate-700/60 rounded-lg border border-slate-700/70">
              {state.allowlist.map((entry) => (
                <li key={entry.id} className="flex items-center gap-2 py-1.5 pl-3 pr-1.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">{entry.hostPath}</code>
                  {entry.tier === 3 && <StatusChip tone="warn">Credentials</StatusChip>}
                  <StatusChip tone={entry.mode === 'rw' ? 'info' : 'neutral'}>
                    {entry.mode === 'rw' ? 'Read-write' : 'Read-only'}
                  </StatusChip>
                  <button
                    type="button"
                    onClick={() => void removeEntry(entry.id)}
                    disabled={busy}
                    className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300 disabled:opacity-50"
                    title="Remove"
                    aria-label={`Remove ${entry.hostPath}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newPath.trim() && !busy) {
                  void addEntry(newPath).then(() => setNewPath(''));
                }
              }}
              aria-label="Add a folder"
              placeholder="/absolute/path/to/folder"
              className={`${INPUT} min-w-0 flex-1 basis-56 font-mono`}
            />
            <Select
              value={newMode}
              onChange={(e) => setNewMode(e.target.value as 'ro' | 'rw')}
              aria-label="Access"
              className="w-36 shrink-0"
            >
              <option value="ro">Read-only</option>
              <option value="rw">Read-write</option>
            </Select>
            <EditorButton
              className="h-9"
              onClick={() => {
                if (!newPath.trim() || busy) return;
                void addEntry(newPath).then(() => setNewPath(''));
              }}
              disabled={!newPath.trim() || busy}
            >
              <Plus className="h-4 w-4" />
              Add
            </EditorButton>
          </div>
        </SettingsSection>
      )}
    </div>
  );
};
