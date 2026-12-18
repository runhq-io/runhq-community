/**
 * BuildPromptComposer — "What would you like to build?"
 *
 * The front door. RunHQ's problem was never that it can't build things, it was
 * that a new workspace opens onto a tool with no obvious first move. This is the
 * first move: one sentence in, a project and a working coding agent out.
 *
 * Everything the composer asks for is answerable without knowing anything about
 * RunHQ. The project name is derived from the prompt and only stops tracking it
 * once the user edits it themselves (the same touched-latch used by the agent and
 * project modals), so for most people it is a label to glance at, not a field to
 * fill in.
 *
 * Nothing asks which coder builds it: every build starts on Claude Code.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowRight, Loader2, Sparkles } from 'lucide-react';
import { DEFAULT_BUILD_CODER } from '@/lib/build/coders';
import { deriveProjectName, FALLBACK_PROJECT_NAME } from '@/lib/build/deriveProjectName';
import type { BuildIntent } from '@/lib/build/buildIntent';

/**
 * i18n keys of the starter prompts, in display order. Two, deliberately: they
 * are there to show what a good prompt looks like, and a short list reads as a
 * hint where a long one reads as a menu to choose from.
 */
const EXAMPLE_KEYS = ['buildExample1', 'buildExample2'] as const;

export interface BuildPromptComposerProps {
  onLaunch: (intent: BuildIntent) => void;
  /** True while the caller is provisioning/creating — disables the whole form. */
  submitting?: boolean;
  /**
   * Refuses submission without implying work is in flight (no spinner) — e.g.
   * the host already knows the launch cannot succeed and says why nearby.
   */
  disabled?: boolean;
  /** Failure from a previous attempt, shown above the button. */
  error?: string | null;
  /** Overrides the button label (e.g. "Create my workspace and start"). */
  submitLabel?: string;
  autoFocus?: boolean;
  /** Renders the headline smaller, for use inside a modal rather than a page. */
  compact?: boolean;
  /**
   * Id stamped on the headline. A dialog hosting the composer points its
   * `aria-labelledby` here so the composer's own heading names the dialog,
   * rather than the dialog restating it.
   */
  headingId?: string;
  /**
   * Extra fields the host needs answered before it can launch — e.g. the
   * machine size and region when the launch also creates a workspace. Rendered
   * inside the composer's card, under the project name, so the whole request
   * still reads as one object.
   */
  settings?: ReactNode;
  /**
   * What the form opens on — a prompt the user already typed (e.g. before a
   * checkout they backed out of). Read once at mount, like any initial value.
   */
  initialIntent?: BuildIntent | null;
}

export function BuildPromptComposer({
  onLaunch,
  submitting = false,
  disabled = false,
  error = null,
  submitLabel,
  autoFocus = false,
  compact = false,
  headingId,
  settings,
  initialIntent = null,
}: BuildPromptComposerProps) {
  const { t } = useTranslation('welcome');
  const [prompt, setPrompt] = useState(initialIntent?.prompt ?? '');
  const [projectName, setProjectName] = useState(initialIntent?.projectName ?? '');
  // Once the user names the project themselves it is theirs — no later keystroke
  // in the prompt may move it. A restored name the user had typed (one that is
  // not what the prompt derives) stays theirs.
  const [nameTouched, setNameTouched] = useState(
    () => !!initialIntent && initialIntent.projectName !== deriveProjectName(initialIntent.prompt).name,
  );
  const promptRef = useRef<HTMLTextAreaElement>(null);

  // Empty prompt → empty name. The derived fallback ("New Project") is a real
  // answer to a real prompt, not something to pre-fill a blank form with — it
  // would read as a decision already taken before the user has said anything.
  const derived = useMemo(() => (prompt.trim() ? deriveProjectName(prompt).name : ''), [prompt]);
  const effectiveName = nameTouched ? projectName : derived;

  useEffect(() => {
    if (autoFocus) promptRef.current?.focus();
  }, [autoFocus]);

  const canSubmit = prompt.trim().length > 0 && effectiveName.trim().length > 0 && !submitting && !disabled;

  const submit = useCallback(() => {
    if (!canSubmit) return;
    onLaunch({ prompt: prompt.trim(), projectName: effectiveName.trim(), coder: DEFAULT_BUILD_CODER });
  }, [canSubmit, prompt, effectiveName, onLaunch]);

  const applyExample = useCallback((text: string) => {
    setPrompt(text);
    setNameTouched(false);
    promptRef.current?.focus();
  }, []);

  // ⌘/Ctrl+Enter, matching every other create-something form in the app. Plain
  // Enter stays a newline so a multi-paragraph brief is typeable.
  const shortcutHint = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '')
    ? '⌘ + Enter'
    : 'Ctrl + Enter';

  return (
    <div className="w-full max-w-2xl">
      <div className={compact ? 'mb-5' : 'text-center mb-8'}>
        {!compact && (
          <div className="w-12 h-12 rounded-2xl bg-blue-600/15 flex items-center justify-center mx-auto mb-5">
            <Sparkles className="w-6 h-6 text-blue-400" />
          </div>
        )}
        {/* The page hero owns the document's h1; the modal variant is a section
            inside a page that already has one. */}
        {compact ? (
          <h2 id={headingId} className="font-semibold text-white tracking-tight text-lg">{t('buildHeadline')}</h2>
        ) : (
          <h1 id={headingId} className="font-semibold text-white tracking-tight text-3xl">{t('buildHeadline')}</h1>
        )}
      </div>

      {/* The prompt and everything it needs, inside one bordered surface so the
          form reads as a single object rather than a stack of fields. */}
      <div className="rounded-2xl border border-slate-700 bg-slate-800/60 focus-within:border-blue-500/70 transition-colors overflow-hidden">
        <textarea
          ref={promptRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          disabled={submitting}
          rows={compact ? 3 : 4}
          placeholder={t('buildPlaceholder')}
          aria-label={t('buildHeadline')}
          // `useFocusTrap` focuses `[data-autofocus]` in preference to the
          // first tabbable node, which in a dialog is the close button. The
          // prompt is what the user came to type into.
          {...(autoFocus ? { 'data-autofocus': true } : {})}
          // The textarea sits flush against the card's rounded, overflow-hidden
          // edge, so the app-wide :focus-visible ring would be clipped to a
          // stray blue sliver along its bottom. The card's own
          // focus-within border is the focus affordance instead.
          className="w-full bg-transparent px-4 py-3.5 text-white text-[15px] leading-relaxed placeholder-slate-500 resize-none outline-none focus-visible:ring-0 focus-visible:ring-offset-0 disabled:opacity-60"
        />

        <div className="border-t border-slate-700/70 px-4 py-3 space-y-3">
          {/* Project name — derived, and mostly ignorable. Kept visible rather
              than silent so nobody is surprised by the folder that appears. */}
          <div className="flex items-center gap-2">
            <label htmlFor="build-project-name" className="text-xs font-medium text-slate-400 shrink-0">
              {t('buildProjectNameLabel')}
            </label>
            <input
              id="build-project-name"
              type="text"
              value={effectiveName}
              onChange={(e) => { setProjectName(e.target.value); setNameTouched(true); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); submit(); }
              }}
              disabled={submitting}
              maxLength={60}
              placeholder={FALLBACK_PROJECT_NAME}
              className="flex-1 min-w-0 bg-slate-900/60 border border-slate-700 rounded-lg px-2.5 py-1.5 text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none disabled:opacity-60"
            />
          </div>

          {settings}
        </div>
      </div>

      {error && (
        <div className="mt-4 p-3 rounded-lg text-sm flex items-start gap-2 bg-red-500/10 border border-red-500/30 text-red-300">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className="flex-1 px-5 py-3 bg-blue-300 hover:bg-blue-200 disabled:bg-slate-700 disabled:text-slate-500 disabled:cursor-not-allowed text-slate-950 font-medium rounded-xl transition-colors flex items-center justify-center gap-2"
        >
          {submitting ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              {t('buildStarting')}
            </>
          ) : (
            <>
              {submitLabel ?? t('buildStart')}
              <ArrowRight className="w-4 h-4" />
            </>
          )}
        </button>
        <span className="hidden sm:block text-[11px] text-slate-500 shrink-0">
          {t('buildShortcutHint', { shortcut: shortcutHint })}
        </span>
      </div>

      {/* Starter prompts. "Nobody knows where to start" is answered most
          directly by showing four things somebody else started with. */}
      <div className="mt-6">
        <p className="text-xs text-slate-500 mb-2">{t('buildExamplesLabel')}</p>
        <div className="flex flex-wrap gap-2">
          {EXAMPLE_KEYS.map((key) => {
            const text = t(key);
            return (
              <button
                key={key}
                type="button"
                disabled={submitting}
                onClick={() => applyExample(text)}
                className="px-3 py-1.5 rounded-full border border-slate-700 bg-slate-800/50 text-xs text-slate-300 hover:border-slate-500 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {text}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
