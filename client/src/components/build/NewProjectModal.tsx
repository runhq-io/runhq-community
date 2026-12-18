/**
 * NewProjectModal — every way to start a project, behind one "New project".
 *
 * Three paths under one mode picker: DESCRIBE IT (the prompt-first composer
 * the welcome screen uses — one sentence in, a project and a working coding
 * agent out; the default), BLANK PROJECT (an empty project, by default with
 * a fresh GitHub repository created and cloned into it) and FROM GITHUB REPO
 * (clone an existing repository). They used to be two modals — "Build
 * something new" and "New Project" — reached from neighbouring buttons, which
 * made the choice between them look like a decision when it is only a
 * question of what you have in hand: an idea, nothing, or a codebase.
 *
 * Opened by the global `runhq:create-project` event (`createProjectEvent`),
 * which Layout — the one mount — listens for, so any surface can offer the
 * entry point with a one-line dispatch and name the mode it wants.
 *
 * The describe-it path launches against the live workspace itself
 * (`useBuildLaunch`) and closes onto the job; the two hand-made paths hand
 * their details to `onSubmit`, and the host closes the modal once the project
 * exists. Either way a launch in flight refuses to close: the project is
 * being created on the server, and dismissing the dialog mid-way would leave
 * the user with no idea whether it happened.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderPlus, Github, Sparkles, X, type LucideIcon } from 'lucide-react';
import { pushEscape, popEscape } from '../TodoModalShell';
import { useFocusTrap } from '../useFocusTrap';
import { BuildPromptComposer } from './BuildPromptComposer';
import { useBuildLaunch } from './useBuildLaunch';
import { ManualProjectForm } from './ManualProjectForm';
import { DEFAULT_NEW_PROJECT_MODE, type NewProjectMode } from './createProjectEvent';
import type { BuildIntent } from '@/lib/build/buildIntent';
import type { NewProjectSubmitData } from '@/lib/createProjectWithRepo';

/** Ties the dialog's accessible name to its title. */
const HEADING_ID = 'new-project-modal-heading';

export interface NewProjectModalProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * The blank / from-GitHub paths' submit. May be async; a thrown error is
   * shown inline and the modal stays open (the host closes it on success).
   */
  onSubmit: (data: NewProjectSubmitData) => void | Promise<void>;
  /** True while the host is creating a hand-made project. */
  isCreating?: boolean;
  /** Mode the modal opens in (the user can still switch). Defaults to describe-it. */
  initialMode?: NewProjectMode;
}

interface ModeOption {
  id: NewProjectMode;
  icon: LucideIcon;
  /** i18n key, namespace-qualified. */
  labelKey: string;
}

/** The three paths, in the order they are offered: an idea, nothing, a codebase. */
const MODES: readonly ModeOption[] = [
  { id: 'build', icon: Sparkles, labelKey: 'welcome:newProjectModeBuild' },
  { id: 'blank', icon: FolderPlus, labelKey: 'sidebar:blankProject' },
  { id: 'github', icon: Github, labelKey: 'sidebar:githubProject' },
];

/**
 * The closed modal renders nothing, so the dialog below is MOUNTED PER OPEN:
 * its mode, the composer's prompt and the hand-made form's fields all start
 * from their defaults every time, with no reset effect to get out of step
 * with an `initialMode` that changed in the same render as `isOpen`.
 */
export function NewProjectModal({ isOpen, ...dialog }: NewProjectModalProps) {
  if (!isOpen) return null;
  return <NewProjectDialog {...dialog} />;
}

function NewProjectDialog({ onClose, onSubmit, isCreating = false, initialMode }: Omit<NewProjectModalProps, 'isOpen'>) {
  const { t } = useTranslation(['welcome', 'sidebar']);
  const { launch, launching, error: launchError } = useBuildLaunch();
  const [mode, setMode] = useState<NewProjectMode>(initialMode ?? DEFAULT_NEW_PROJECT_MODE);
  const dialogRef = useRef<HTMLDivElement>(null);

  const busy = launching || isCreating;

  const onLaunch = useCallback(async (intent: BuildIntent) => {
    const result = await launch(intent);
    // Stay open on failure so the error is attached to the prompt that caused
    // it and the user can edit and retry without retyping.
    if (result) onClose();
  }, [launch, onClose]);

  const attemptClose = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  // The shared Escape stack, so ESC closes the TOPMOST overlay rather than
  // whichever one happens to hold focus (the pattern QuickTaskModal uses).
  useEffect(() => {
    pushEscape(attemptClose);
    return () => popEscape(attemptClose);
  }, [attemptClose]);

  // Keeps Tab inside the dialog and restores focus to whatever opened it.
  useFocusTrap(dialogRef, true);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-black/60 p-4 sm:p-8"
      onClick={attemptClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={HEADING_ID}
        className="relative w-full max-w-2xl my-auto max-h-[90vh] flex flex-col rounded-2xl border border-slate-700 bg-slate-900 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-5 pb-4 shrink-0">
          <div className="flex items-center justify-between gap-4 mb-4">
            <h2 id={HEADING_ID} className="text-lg font-semibold text-white tracking-tight">{t('welcome:newProject')}</h2>
            <button
              type="button"
              onClick={attemptClose}
              disabled={busy}
              aria-label="Close"
              className="text-slate-400 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* The mode picker — the same chip pattern as the channel-type
              picker. What you have in hand decides the path: an idea, nothing,
              or a codebase. */}
          <div role="radiogroup" aria-label={t('welcome:newProject')} className="grid grid-cols-3 gap-2">
            {MODES.map((option) => {
              const selected = option.id === mode;
              const Icon = option.icon;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy}
                  onClick={() => setMode(option.id)}
                  className={`flex items-center justify-center gap-2 p-2.5 rounded-lg border transition-colors disabled:opacity-50 ${
                    selected
                      ? 'border-blue-500 bg-blue-500/10 text-blue-400'
                      : 'border-slate-600 bg-slate-700/50 text-slate-400 hover:border-slate-500 hover:text-slate-300'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="text-xs font-medium truncate">{t(option.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </div>

        {mode === 'build' ? (
          <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6">
            <BuildPromptComposer
              onLaunch={onLaunch}
              submitting={launching}
              error={launchError}
              autoFocus
              compact
            />
          </div>
        ) : (
          <ManualProjectForm
            mode={mode}
            onSubmit={onSubmit}
            onCancel={attemptClose}
            isCreating={isCreating}
          />
        )}
      </div>
    </div>
  );
}
