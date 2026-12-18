import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles, Loader2, AlertTriangle } from 'lucide-react';
import { SELECT } from '../settings/settingsForm';
import { PRIMARY_BUTTON } from '../users/crmControls';
import type {
  PreviewCoderKind,
  PreviewCoderKindOption,
  PreviewSetupProgress,
  PreviewSetupResult,
  PreviewStartCommandSuggestion,
} from '@runhq/server-protocol';

interface AiPreviewSetupProps {
  projectId: string;
  /**
   * Called with the AI run's best attempt once it resolves — for BOTH a
   * successful (`ok: true`) and a failed-but-attempted (`ok: false`) result,
   * since even a failed run's last attempt is worth prefilling for the user to
   * finish by hand. The caller wires this into the tab's existing controlled
   * setup-command / start-commands state; nothing here saves on its own — the
   * user reviews/edits and Saves via the page's existing unsaved-changes bar.
   */
  onPrefill: (setupCommand: string | null, startCommands: PreviewStartCommandSuggestion[]) => void;
}

/**
 * "Set up with AI" affordance for the PR-Preview settings tab: picks a CLI
 * **kind** (Claude Code / Codex — never an agent entity: `runHeadlessCoder`
 * only ever looks at `run.kind`, and login is a per-KIND credential file, not
 * per-agent), runs the server's autonomous setup-command discovery loop
 * (`window.server.preview.aiSetup`), streams its progress inline, and on
 * completion hands the best attempt back to the caller via {@link onPrefill}.
 *
 * Visually mirrors {@link PreviewStartupListEditor}'s magic-wand auto-detect
 * (violet accent, Loader2-while-busy, note/error rows below the button) for
 * consistency with the normal-preview tab, but is wired to the dedicated AI
 * preview-setup bridge rather than the plain-preview analyzer.
 */
export const AiPreviewSetup: React.FC<AiPreviewSetupProps> = ({ projectId, onPrefill }) => {
  const { t } = useTranslation('projects');

  // CLI-kind picker — always exactly the two kinds `runHeadlessCoder`
  // supports, defaulting to a logged-in kind and preferring Claude Code, so
  // the affordance is usable with zero clicks whenever a CLI is already
  // logged in. Works even with zero coder agents in the project.
  const [kinds, setKinds] = useState<PreviewCoderKindOption[]>([]);
  const [selectedKind, setSelectedKind] = useState<PreviewCoderKind | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const preview = (window as any).server?.preview;
        const list: PreviewCoderKindOption[] = (await preview?.coderKinds?.(projectId)) ?? [];
        if (cancelled) return;
        setKinds(list);
        const preferred = list.find((k) => k.loggedIn && k.kind === 'claude') ?? list.find((k) => k.loggedIn) ?? list[0] ?? null;
        setSelectedKind(preferred?.kind ?? null);
      } catch {
        // Never throw from the picker — an unreachable bridge just renders the
        // "no coder agent" state; running the setup will surface the real error.
        if (!cancelled) setKinds([]);
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const selectedKindOption = kinds.find((k) => k.kind === selectedKind) ?? null;

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<PreviewSetupProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PreviewSetupResult | null>(null);

  const runSetup = async () => {
    const bridge = (window as any).server?.preview;
    if (!bridge?.aiSetup || !selectedKindOption?.loggedIn || !selectedKind || busy) return;
    setBusy(true);
    setError(null);
    setProgress(null);
    setResult(null);
    try {
      const res: PreviewSetupResult = await bridge.aiSetup(
        projectId,
        selectedKind,
        (p: PreviewSetupProgress) => setProgress(p),
      );
      setResult(res);
      // Prefill on both outcomes — the failed path's last attempt is still the
      // best starting point for the user to finish by hand.
      onPrefill(res.setupCommand, res.startCommands);
    } catch (err) {
      // aiSetup rejects on auth (not-logged-in), a run already in flight, or a
      // transport/server error — surface it inline and never leave the button
      // stuck in a busy state.
      setError(err instanceof Error ? err.message : t('aiPreviewSetupFailed'));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="ai-preview-setup-agent" className="shrink-0 text-sm text-slate-200">
          {t('aiPreviewSetupAgentLabel')}
        </label>
        <select
          id="ai-preview-setup-agent"
          value={selectedKind ?? ''}
          onChange={(e) => setSelectedKind((e.target.value || null) as PreviewCoderKind | null)}
          disabled={kinds.length === 0 || busy}
          className={`${SELECT} min-w-0 max-w-xs`}
        >
          {kinds.length === 0 && <option value="">{t('aiPreviewSetupNoCoders')}</option>}
          {kinds.map((k) => (
            <option key={k.kind} value={k.kind}>
              {k.label} — {k.loggedIn ? t('aiPreviewSetupLoggedIn') : t('aiPreviewSetupNotLoggedIn')}
            </option>
          ))}
        </select>

        <button
          type="button"
          data-testid="ai-preview-setup-button"
          onClick={() => void runSetup()}
          disabled={!selectedKindOption?.loggedIn || busy}
          title={t('aiPreviewSetupButtonTitle')}
          className={`ml-auto ${PRIMARY_BUTTON}`}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          {busy ? t('aiPreviewSetupButtonBusy') : t('aiPreviewSetupButton')}
        </button>
      </div>

      {selectedKindOption && !selectedKindOption.loggedIn && (
        <p className="flex items-center gap-1.5 text-xs text-amber-300">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          {t('aiPreviewSetupLoginHint', { agent: selectedKindOption.label })}
        </p>
      )}

      {busy && progress && (
        <p data-testid="ai-preview-setup-progress" className="flex items-center gap-1.5 text-xs text-blue-200">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          {progress.message}
        </p>
      )}

      {error && (
        <p data-testid="ai-preview-setup-error" className="text-xs text-rose-300" role="alert">
          {error}
        </p>
      )}

      {result?.ok && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-300">
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          {t('aiPreviewSetupSuccess', { rounds: result.rounds })}
        </p>
      )}

      {result && !result.ok && (
        <div className="space-y-1.5">
          <p className="text-xs text-amber-300">{result.error}</p>
          <details className="text-xs">
            <summary className="cursor-pointer text-slate-400 hover:text-slate-200">
              {t('aiPreviewSetupBootLogs')}
            </summary>
            <pre className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-slate-700/70 bg-slate-900 p-2 font-mono text-xs text-slate-400">
              {result.logs}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
};
