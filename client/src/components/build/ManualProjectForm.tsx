/**
 * ManualProjectForm — the New Project modal's two hand-made paths: a blank
 * project (with, by default, a fresh GitHub repository created and cloned into
 * it) or one cloned from an existing GitHub repository.
 *
 * This is the body the old standalone New Project modal had, lifted out so
 * the consolidated modal can put it beside the prompt-first composer under
 * one mode picker. It owns its own field state and submits through
 * `onSubmit`; the host decides what happens to the project afterwards. A
 * thrown `onSubmit` error is shown inline and the form stays put — nobody
 * should retype a name because a clone failed.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeFolderNameInput, slugifyFolderName } from '@runhq/server-protocol';
import { useProjectBaseDir } from '@runhq/ui';
import { GithubRepoPicker } from '../github/GithubRepoPicker';
import { CreateGithubRepoOption, type CreateGithubRepoState } from '../github/CreateGithubRepoOption';
import type { GithubRepo } from '../../api/githubApi';
import type { NewProjectSubmitData } from '../../lib/createProjectWithRepo';

export interface ManualProjectFormProps {
  /** Which of the two hand-made paths is on screen. */
  mode: 'blank' | 'github';
  /**
   * May be async; a thrown error is shown inline and the form stays open
   * (the host closes the modal on success). `github` is present when the
   * project should end up linked to a GitHub repo — an existing one to clone,
   * or a new one to create and then clone.
   */
  onSubmit: (data: NewProjectSubmitData) => void | Promise<void>;
  onCancel: () => void;
  isCreating?: boolean;
}

export function ManualProjectForm({ mode, onSubmit, onCancel, isCreating }: ManualProjectFormProps) {
  const { t } = useTranslation('sidebar');
  const [name, setName] = React.useState('');
  const [folderName, setFolderName] = React.useState('');
  const [folderEdited, setFolderEdited] = React.useState(false);
  const [selectedRepo, setSelectedRepo] = React.useState<{ repo: GithubRepo; installationId: number } | null>(null);
  // What the "Create a GitHub repository" option currently amounts to. Starts
  // pending so Create can't fire before the option has reported in.
  const [newRepo, setNewRepo] = React.useState<CreateGithubRepoState>({ status: 'pending' });
  const [error, setError] = React.useState<string | null>(null);

  // Switching path clears a stale error; the fields carry over, since a name
  // typed for a blank project is still the name once "from GitHub" is picked.
  React.useEffect(() => { setError(null); }, [mode]);

  const handleNameChange = (value: string) => {
    setName(value);
    if (!folderEdited) setFolderName(slugifyFolderName(value));
  };

  // Typing keeps a separator at the end ("jev-" on the way to "jev-mod");
  // everything that USES the folder reads the finished `folderSlug`, and
  // leaving the field settles the text onto it.
  const handleFolderChange = (value: string) => {
    setFolderName(normalizeFolderNameInput(value));
    setFolderEdited(true);
  };
  const folderSlug = slugifyFolderName(folderName);
  const projectBaseDir = useProjectBaseDir();

  // Picking a repo seeds name + folder from the repo name; both stay editable.
  const handleSelectRepo = (repo: GithubRepo, installationId: number) => {
    setSelectedRepo({ repo, installationId });
    setName(repo.name);
    setFolderName(slugifyFolderName(repo.name));
    setFolderEdited(false);
    setError(null);
  };

  // A pending new-repo option holds Create: it is never silently dropped. The
  // option's own UI says what it's waiting on, and turning it off proceeds.
  const canSubmit = name.trim().length > 0 && folderSlug.length > 0 && !isCreating
    && (mode === 'blank' ? newRepo.status !== 'pending' : selectedRepo != null);

  const github = (): NewProjectSubmitData['github'] => {
    if (mode === 'github') {
      return selectedRepo ? {
        kind: 'existing',
        installationId: selectedRepo.installationId,
        owner: selectedRepo.repo.owner,
        repo: selectedRepo.repo.name,
        cloneUrl: selectedRepo.repo.clone_url,
        defaultBranch: selectedRepo.repo.default_branch,
      } : undefined;
    }
    return newRepo.status === 'ready' ? { kind: 'create', ...newRepo.draft } : undefined;
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setError(null);
    try {
      const source = github();
      await onSubmit({
        name: name.trim(),
        folderName: folderSlug,
        ...(source ? { github: source } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    }
  };

  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && canSubmit) void handleSubmit();
  };

  return (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto px-6">
        {error && (
          <div className="mb-4 px-3 py-2 rounded-lg border border-red-500/30 bg-red-500/10 text-xs text-red-300">
            {error}
          </div>
        )}

        {mode === 'github' && (
          <div className="mb-4">
            <GithubRepoPicker
              disabled={isCreating}
              onSelectRepo={handleSelectRepo}
              selectedRepoFullName={selectedRepo?.repo.full_name ?? null}
            />
          </div>
        )}

        <div className="mb-3">
          <label htmlFor="new-project-name" className="block text-xs text-slate-400 mb-1">{t('projectName')}</label>
          <input
            id="new-project-name"
            type="text"
            value={name}
            onChange={(e) => handleNameChange(e.target.value)}
            onKeyDown={onEnter}
            placeholder={t('createProjectPlaceholder')}
            maxLength={64}
            // `useFocusTrap` sends the initial focus here rather than to the
            // dialog's close button.
            data-autofocus
            className="w-full px-3 py-2 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none"
            disabled={isCreating}
          />
        </div>

        <div className="mb-1">
          <label htmlFor="new-project-folder" className="block text-xs text-slate-400 mb-1">{t('folderName')}</label>
          <input
            id="new-project-folder"
            type="text"
            value={folderName}
            onChange={(e) => handleFolderChange(e.target.value)}
            onBlur={() => setFolderName(folderSlug)}
            onKeyDown={onEnter}
            placeholder={t('folderNamePlaceholder')}
            maxLength={64}
            className="w-full px-3 py-2 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none font-mono"
            disabled={isCreating}
          />
        </div>
        {/* Where the server will make it: its own project base (GET /info). */}
        <p className="text-xs text-slate-500 font-mono mt-1 mb-2">
          {projectBaseDir}/{folderSlug}
        </p>

        {/* Creating a repo alongside is safe precisely because a new project's
            folder is empty: the link step clones the fresh repo into it.
            (Settings' picker links repos into folders that may already have
            files, so it doesn't offer this.) */}
        {mode === 'blank' && (
          <div className="mb-2">
            <CreateGithubRepoOption
              disabled={isCreating}
              defaultName={folderSlug}
              onChange={setNewRepo}
            />
          </div>
        )}
      </div>

      <div className="flex gap-3 justify-end px-6 py-4 border-t border-slate-700">
        <button
          type="button"
          onClick={onCancel}
          disabled={isCreating}
          className="px-4 py-2 text-sm text-slate-300 hover:bg-slate-700 rounded-lg transition-colors disabled:opacity-50"
        >
          {t('common:cancel')}
        </button>
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit}
          className="px-4 py-2 text-sm bg-blue-300 hover:bg-blue-200 disabled:bg-slate-700 disabled:cursor-not-allowed text-slate-950 rounded-lg transition-colors flex items-center gap-2"
        >
          {isCreating ? (
            <>
              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              {t('creating')}
            </>
          ) : t('createProject')}
        </button>
      </div>
    </>
  );
}
