import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader, Plus, Trash2 } from 'lucide-react';
import type { WorktreeRulesStateDTO } from '../../types/worktreeRules';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { INPUT, LinkButton, SwitchRow } from '../../components/settings/settingsForm';
import { EditorButton, StatusChip } from '../../components/users/crmControls';

/**
 * Per-project worktree access-rules settings.
 *
 * Lets a project admin toggle whether externally-submitted (widget) tickets
 * are confined to a boxed-in agent restricted to this project, and edit the
 * deny-glob list of paths (secrets, `.env` files, etc.) hidden from that
 * agent. Surfaces a warning when any denied path is already tracked in git —
 * masking the working copy can't retroactively scrub git history.
 *
 * Mirrors `SandboxSection`'s loading/error/busy-guarding conventions. Two
 * cards: the switch (its state said once, in the header), then the paths.
 */

const DEFAULT_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];

interface WorktreeRulesSectionProps {
  projectId: string;
}

export const WorktreeRulesSection: React.FC<WorktreeRulesSectionProps> = ({ projectId }) => {
  const [state, setState] = useState<WorktreeRulesStateDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newGlob, setNewGlob] = useState('');

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const data = await window.server.worktreeRules.getState(projectId);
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

  // Live updates: the server emits `project:worktree-rules-changed` with the
  // full next state after any mutation. Apply only when the change matches
  // the project we're viewing — other tabs may receive events for siblings.
  useEffect(() => {
    const unsub = window.server.worktreeRules.onChanged((next) => {
      if (next?.projectId === projectId) setState(next);
    });
    return unsub;
  }, [projectId]);

  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.server.worktreeRules.setEnabled(projectId, enabled);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setGlobs = async (globs: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.server.worktreeRules.setDeniedGlobs(projectId, globs);
      setState(next);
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
        Loading worktree rules…
      </div>
    );
  }

  if (!state) {
    return (
      <p className="rounded-xl border border-rose-800/60 bg-rose-950/40 px-5 py-3.5 text-sm text-rose-300" role="alert">
        Couldn&rsquo;t load the worktree rules{error ? `: ${error}` : '.'}
      </p>
    );
  }

  const addGlob = () => {
    const g = newGlob.trim();
    if (!g || state.deniedGlobs.includes(g)) return;
    setNewGlob('');
    void setGlobs([...state.deniedGlobs, g]);
  };

  return (
    <div className={SECTIONS}>
      {error && (
        <p className="rounded-lg border border-rose-800/60 bg-rose-950/40 px-3 py-2 text-xs text-rose-300" role="alert">{error}</p>
      )}

      <SettingsSection
        title="Widget tickets"
        badge={<StatusChip tone={state.enabled ? 'good' : 'neutral'}>{state.enabled ? 'Boxed in' : 'Off'}</StatusChip>}
      >
        <SwitchRow
          label="Box in their agents"
          hint="No other projects, none of the blocked paths. If the box fails, the agent doesn’t start."
          on={state.enabled}
          disabled={busy}
          onToggle={(next) => void setEnabled(next)}
        />
      </SettingsSection>

      <SettingsSection
        title="Blocked paths"
        action={state.deniedGlobs.length === 0 && (
          <LinkButton onClick={() => void setGlobs([...DEFAULT_GLOBS])} disabled={busy}>
            Use defaults
          </LinkButton>
        )}
      >
        {state.trackedMatches.length > 0 && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-800/60 bg-amber-950/30 px-3 py-2.5 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
            <div className="min-w-0">
              <p>
                <span className="font-semibold">Already committed.</span> Blocking hides the file, not its git
                history — rotate the secret and remove it from history.
              </p>
              <ul className="mt-1 space-y-0.5 font-mono">
                {state.trackedMatches.map((m) => <li key={m}>{m}</li>)}
              </ul>
            </div>
          </div>
        )}

        {state.deniedGlobs.length === 0 ? (
          <p className="text-sm text-slate-400">Nothing blocked.</p>
        ) : (
          <ul className="divide-y divide-slate-700/60 rounded-lg border border-slate-700/70">
            {state.deniedGlobs.map((g) => (
              <li key={g} className="flex items-center gap-2 py-1.5 pl-3 pr-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">{g}</code>
                <button
                  type="button"
                  onClick={() => void setGlobs(state.deniedGlobs.filter((x) => x !== g))}
                  disabled={busy}
                  className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300 disabled:opacity-50"
                  title="Remove"
                  aria-label={`Remove ${g}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex gap-2">
          <input
            type="text"
            value={newGlob}
            onChange={(e) => setNewGlob(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addGlob();
            }}
            aria-label="Add a path"
            placeholder=".env, secrets/**, *.pem"
            className={`${INPUT} min-w-0 flex-1 font-mono`}
          />
          <EditorButton onClick={addGlob} disabled={busy || !newGlob.trim()} className="h-9">
            <Plus className="h-4 w-4" /> Add
          </EditorButton>
        </div>
      </SettingsSection>
    </div>
  );
};
