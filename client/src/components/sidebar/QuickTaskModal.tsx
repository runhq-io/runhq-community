/**
 * QuickTaskModal — the "New Job" dialog.
 *
 * Extracted verbatim from the legacy left sidebar so it could be mounted both
 * there and globally by the shell (`pages/ServerPage.tsx`), which is now its
 * only mount. Opening it is driven by the global
 * `useJobStore().quickTaskProjectId` state, set from the inline "+" New Job
 * button, the project context menu, and the Ctrl+Shift+J shortcut.
 *
 * The person picks the coder — Claude Code or Codex, and its model — and the
 * workspace remembers the pick each job starts on, so the next New job opens
 * on it (NewJobCoderSelect).
 *
 * Surfaces that want a job about something specific (the Deploy tab's "Start
 * job to fix …" buttons) open THIS dialog with a `seed` — the brief typed in,
 * the task title set — rather than filing a task and handing the person a
 * different screen to start it from. One way to start a job, everywhere.
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { X, Paperclip } from 'lucide-react';
import { EditorButton } from '../users/crmControls';
import { DEPLOY_FIX_LOOP_MAX_FAILURES, withDeployFixLoopBrief, type NewJobCoderChoice, type TodoAttachment } from '@runhq/server-protocol';
import {
  useJobStore,
  newJobTaskTitle,
  ticketPlacement,
  resolveNewJobWorktree,
  buildNewJobPayload,
  resolveCoderPick,
  useNewJobCoderOptions,
  startJobInBackground,
  type NewJobSeed,
} from '@runhq/ui';
import { useChannelsByProject } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useProjectGithubLinked } from '../../hooks/useProjectGithubLinked';
import { useDefaultTaskUseWorktree } from '../../hooks/useDefaultTaskUseWorktree';
import { openProjectGithubSettings } from '../../lib/openProjectGithubSettings';
import { useTodoStore } from '../../stores/todoStore';
import { pushEscape, popEscape } from '../TodoModalShell';
import { DiscardCreateTodoConfirm } from '../DiscardCreateTodoConfirm';
import { TodoAttachmentThumb, AttachmentLightbox } from '../TodoView';
import { PendingAttachmentThumb } from '../PendingAttachmentThumb';
import { DictateButton, DictationError } from '../DictateButton';
import { useFieldDictation } from '../../hooks/useDictation';
import { dictateOnNewJob } from '../../lib/dictation/autoDictate';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { useAttachmentUploads } from '../../hooks/useAttachmentUploads';
import { useFileDrop } from '../../hooks/useFileDrop';
import { DropAffordance } from '../chat/AttachmentTray';
import { useFormDraft, writeFormDraft } from '../../stores/formDraftSync';
import { parseJobFormDraft, type JobFormDraft } from '../../lib/formDrafts';
import { useHasOwnBrowser } from '../../hooks/useRemoteBrowsers';
import { NewJobCoderSelect } from './NewJobCoderSelect';

export const QuickTaskModal: React.FC<{
  projectId: string;
  /** Opened pre-filled for something specific — see the file comment. */
  seed?: NewJobSeed | null;
  onClose: () => void;
  /** Saved without starting: open what was saved. */
  onSaved?: (todoId: string) => void;
  /**
   * Bring the project's Jobs list on screen — where a started job's "Starting…"
   * row shows. Omitted (a phone), Start leaves the screen as it is: someone
   * starting several jobs in a row stays where they are.
   */
  onShowJobs?: () => void;
  /** Open a job (the one just started, once it exists). Omitted (a phone), it opens only when tapped. */
  onSelectJob?: (jobId: string) => void;
}> = ({ projectId, seed, onClose, onSaved,
  onShowJobs, onSelectJob }) => {
  // What the person typed survives a reload, a closed tab and a dropped
  // connection: the form opens on their last unsent draft (one per workspace
  // and person, shown in the project it was written for), and every change is
  // written back — see formDraftSync.ts. A seeded form opens on its seed
  // instead, leaving the person's own draft alone until they edit here.
  const draft = useFormDraft<JobFormDraft>('job', {
    parse: parseJobFormDraft,
    restore: !seed,
    accepts: (d) => d.projectId === projectId,
    onRemote: (d) => applyDraft(d),
  });
  const restored = draft.initial;
  const [description, setDescription] = useState(seed?.description ?? restored?.description ?? '');
  // Jobs are filed as todo tasks unless the person unticks it (`null` until
  // they touch the checkbox, so an untouched draft keeps following this).
  const [createAsTodoChoice, setCreateAsTodoChoice] = useState<boolean | null>(restored?.createAsTodo ?? null);
  const createAsTodo = createAsTodoChoice ?? true;
  // Worktree (isolated branch) choice — mirrors the todo-page create flow.
  // Only meaningful for git-backed projects (those with a working folder to
  // branch from) and only when the job is created as a todo task. Until the
  // user touches the checkbox (`null`) it follows the default: ON for
  // git-backed projects so coding tasks get an isolated branch, unless the
  // server owner has turned that default off. Once touched it is theirs — no
  // later input may move it.
  const [worktreeChoice, setWorktreeChoice] = useState<boolean | null>(restored?.useWorktree ?? null);
  // "Use my browser": the job may drive the member's own connected browser; the team reads it,
  // only the member instructs it. Off unless chosen; offered only when they have a browser connected, of either kind.
  const hasBrowser = useHasOwnBrowser();
  // The coder and its model. Until the person picks here (`null`) it follows
  // their last pick, which the workspace keeps when a job starts on it. No
  // answer from the workspace yet: no picker, and the job runs the default.
  const coderOptions = useNewJobCoderOptions();
  const [coderChoice, setCoderChoice] = useState<NewJobCoderChoice | null>(restored?.coder ?? null);
  const coder = coderOptions ? resolveCoderPick(coderOptions, coderChoice) : null;
  const [useBrowser, setUseBrowser] = useState(false);
  // Multipart upload (not a base64 data URL) so each file reports its progress.
  const { attachments, setAttachments, enqueue, pending, cancel, uploading, failed } = useAttachmentUploads(
    (file, onProgress) => window.server.todos.uploadFile(file, file.name, onProgress),
    restored?.attachments,
  );
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [lightboxAttachment, setLightboxAttachment] = useState<TodoAttachment | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  // Grows with the text up to a cap, then scrolls inside; declared before
  // the dictation so a dictated result is revealed at its final height.
  useAutoGrowTextarea(descriptionRef, description);
  const dictation = useFieldDictation({ value: description, onChange: setDescription, fieldRef: descriptionRef });
  // Opened with "Dictate when New job opens" on (Settings › Voice):
  // listen at once, after whatever the form opened on. Once per
  // opening, read as it opens — and only when some engine can hear, which may
  // be known only after the workspace's coder engines load. Re-armed by the
  // cleanup, which follows the dictation's own unmount abort: a remount
  // (StrictMode's in development) listens again rather than leaving a session
  // that was aborted under it.
  const autoDictate = useRef(dictateOnNewJob());
  const { supported: dictationSupported, listen: listenForBrief } = dictation;
  useEffect(() => {
    if (!autoDictate.current || !dictationSupported) return;
    autoDictate.current = false;
    listenForBrief();
    return () => {
      autoDictate.current = true;
    };
  }, [dictationSupported, listenForBrief]);
  const createJob = useJobStore((s) => s.createJob);
  const createTodo = useTodoStore((s) => s.createTodo);
  const channels = useChannelsByProject(projectId);
  // A worktree needs a working folder to branch from — that's the only hard
  // requirement (same gate the todo-page create flow uses).
  const worktreeAvailable = useProjectStore(
    (s) => !!s.projects.get(projectId)?.startingFolder,
  );

  // The isolated branch only delivers its value (a PR for review) when the
  // project's repo is connected to GitHub. While the link is still loading we
  // treat it as "unknown" (toggle stays enabled); once we know it's NOT
  // connected the toggle is disabled + forced off.
  const { linked: githubLinked, loading: githubLoading } = useProjectGithubLinked(projectId);
  const branchAllowed = githubLoading || githubLinked;

  const [deployLoopChoice, setDeployLoopChoice] = useState(false);
  const deployLoopArmed = useRef(false);
  // It ships through a task's branch and pull request, so while it is on the job
  // has a branch. That is derived, not written over the person's own choice,
  // which is what unticking it goes back to.
  const deployLoopPossible = !!seed?.deployLoop && !seed.deployLoop.unavailable && createAsTodo && worktreeAvailable && branchAllowed;
  const deployLoopOn = deployLoopPossible && deployLoopChoice;
  const chooseWorktree = (on: boolean) => {
    setWorktreeChoice(on);
    // Refusing the branch refuses what needs it.
    if (!on) setDeployLoopChoice(false);
  };

  // Server-wide default for the isolated-branch checkbox (Server Settings).
  const worktreeDefaultOn = useDefaultTaskUseWorktree();
  // Both inputs resolve asynchronously — the project's folder/GitHub link arrives
  // via WS, and the server settings may not have hydrated yet (until they do,
  // `worktreeDefaultOn` optimistically reads `true`). An untouched toggle is
  // derived from them, so it follows them in either direction rather than
  // latching ON and stranding a workspace whose owner disabled the default.
  const { useWorktree, effective: effectiveUseWorktree } = resolveNewJobWorktree({
    choice: deployLoopOn ? true : worktreeChoice,
    worktreeAvailable,
    defaultOn: worktreeDefaultOn,
    branchAllowed,
  });

  // The draft of what the form holds. Choices left at their default are
  // stored as null so they keep following it; a form with nothing typed or
  // attached is no draft at all.
  function draftOf(f: Omit<JobFormDraft, 'projectId'>): JobFormDraft | null {
    if (f.description.trim() === '' && f.attachments.length === 0) return null;
    return { projectId, ...f };
  }

  // Another device wrote a later draft while this form was still untouched:
  // show it, and say what the form now holds.
  function applyDraft(d: JobFormDraft | null): JobFormDraft | null {
    const next = {
      description: d?.description ?? '',
      attachments: d?.attachments ?? [],
      createAsTodo: d?.createAsTodo ?? null,
      useWorktree: d?.useWorktree ?? null,
      coder: d?.coder ?? null,
    };
    setDescription(next.description);
    setAttachments(next.attachments);
    setCreateAsTodoChoice(next.createAsTodo);
    setWorktreeChoice(next.useWorktree);
    setCoderChoice(next.coder);
    return draftOf(next);
  }

  // Write every change through.
  const { save: saveDraft } = draft;
  useEffect(() => {
    saveDraft(draftOf({ description, attachments, createAsTodo: createAsTodoChoice, useWorktree: worktreeChoice, coder: coderChoice }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draftOf reads only projectId
  }, [saveDraft, projectId, description, attachments, createAsTodoChoice, worktreeChoice, coderChoice]);

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      enqueue(files);
    }
  };

  const { isDraggingFiles, dropHandlers } = useFileDrop(enqueue);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    enqueue(files);
  };

  // Start the job. The dialog closes the moment Start is pressed: the
  // sequence below (file the task, arm "Deploy until it works", create the job)
  // runs in the background (jobStarts), shown in the Jobs list as a
  // "Starting…" row until the job exists, then the job opens. A failure stays
  // in the list with the reason and Retry, so nothing typed is lost.
  /** `description` is the brief as it stands once dictation has finished — not the render's state. */
  const submitJob = (description: string) => {
    // Everything is read now: the dialog (and its state) is gone by the time
    // the steps run, and Retry must start what was pressed, not what a later
    // dialog holds.
    const title = newJobTaskTitle(description, seed?.title);
    const brief = withDeployFixLoopBrief(description.trim(), deployLoopOn ? seed?.deployLoop?.brief : null) || undefined;
    const taskAttachments = attachments.length ? attachments : undefined;
    const placement = createAsTodo ? ticketPlacement(projectId, channels) : null;
    const deployLoop = deployLoopOn ? seed?.deployLoop : undefined;
    const onTaskFiled = seed?.onTaskFiled;
    const withBranch = effectiveUseWorktree;
    const remoteBrowser = hasBrowser && useBrowser;
    const pickedCoder = coder;
    const typed: JobFormDraft = {
      projectId,
      description,
      attachments,
      createAsTodo: createAsTodoChoice,
      useWorktree: worktreeChoice,
      coder: coderChoice,
    };
    // Progress carried across Retry: a filed task is reused, an armed loop
    // is not armed twice.
    let filedTodoId: string | null = null;
    let armed = false;

    const run = async (): Promise<string> => {
      let todoId: string | null = filedTodoId;
      if (placement && !todoId) {
        todoId = await createTodo({
          ...placement,
          title,
          description: brief,
          attachments: taskAttachments,
          useWorktree: withBranch,
        });
        // Falling through would start a plain job on the shared checkout in
        // place of the task (and isolated branch) asked for.
        if (!todoId) throw new Error('Couldn’t create the job.');
        filedTodoId = todoId;
        onTaskFiled?.(todoId);
      }
      // Before the job starts, so its first merge already counts. A failure
      // stops here: what was asked for is a deploy that keeps trying.
      if (deployLoop && todoId && !armed) {
        try {
          await deployLoop.arm(todoId);
        } catch (err) {
          throw new Error(err instanceof Error && err.message ? err.message : 'Couldn’t turn on Deploy until it works.');
        }
        armed = true;
      }
      // `command` only without a task, `createBranch` only with one: see buildNewJobPayload.
      const jobId = await createJob(buildNewJobPayload({
        projectId,
        todoId,
        description,
        createBranch: withBranch,
        remoteBrowser,
        coder: pickedCoder,
      }));
      if (!jobId) throw new Error(todoId ? 'The job was saved, but it couldn’t start.' : 'Couldn’t start the job.');
      return jobId;
    };

    draft.clear();
    onClose();
    // Where the "Starting…" row is.
    onShowJobs?.();

    // Open the job when it exists — unless the person has moved on meanwhile
    // (another job, another project), which is theirs to keep looking at.
    const selectedAtStart = useJobStore.getState().selectedJobId;
    const stillHere = () =>
      useJobStore.getState().selectedJobId === selectedAtStart
      && useProjectStore.getState().selectedProjectId === projectId;
    startJobInBackground({
      projectId,
      title,
      run,
      onStarted: (jobId) => {
        if (onSelectJob && stillHere()) onSelectJob(jobId);
      },
      canEdit: () => filedTodoId === null,
      edit: () => {
        writeFormDraft('job', JSON.stringify(typed), { immediate: true });
        useJobStore.getState().setQuickTaskProjectId(projectId, seed ? { ...seed, description } : undefined);
      },
    });
  };

  // Which button is waiting on the dictation's last words: it spins from the press.
  const [pressed, setPressed] = useState<'start' | 'save' | null>(null);
  // File the job with no agent: it waits in Not started, open on screen.
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const handleSave = async () => {
    if (uploading || saving) return;
    setPressed('save');
    // Mid-dictation, Save is Stop then Save: the words still in flight land
    // first, and the whole of what was said is saved.
    const description = await dictation.finish();
    // A second press while the last words land: the first one saves.
    if (description === null) return;
    if (!description.trim() && attachments.length === 0) return;
    setSaving(true);
    setSaveError(null);
    let todoId: string | null = null;
    try {
      todoId = await createTodo({
        ...ticketPlacement(projectId, channels),
        title: newJobTaskTitle(description, seed?.title),
        description: description.trim() || undefined,
        attachments: attachments.length ? attachments : undefined,
        useWorktree: effectiveUseWorktree,
      }) ?? null;
    } catch {
      // Answered below, the same as a refusal: the words stay and Save can retry.
    } finally {
      setSaving(false);
    }
    if (!todoId) {
      setSaveError('Couldn’t save the job.');
      return;
    }
    seed?.onTaskFiled?.(todoId);
    draft.clear();
    onClose();
    onSaved?.(todoId);
  };

  const handleSubmit = async () => {
    // Starting mid-upload would create the job without the files still in flight.
    if (uploading) return;
    setPressed('start');
    // Mid-dictation, Start is Stop then Start: the words still in flight land
    // first, and the whole of what was said is the brief.
    const description = await dictation.finish();
    // A second press while the last words land: the first one starts.
    if (description === null) return;
    // Which view the job opens in (chat or terminal) is the person's own
    // coder-pane preference, snapshotted server-side at creation — there is no
    // per-job override to set here any more.
    submitJob(description);
  };

  // The user has invested content if they typed a description or attached
  // files. Closing then (ESC / X) would discard real work, so guard it behind a
  // confirmation. An empty draft closes immediately. A click outside the
  // dialog is not a request to close: with content it does nothing at all
  // (no discard prompt), and it only dismisses an empty form.
  const hasContent = description.trim().length > 0 || attachments.length > 0;

  const attemptClose = useCallback(() => {
    if (hasContent) {
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  }, [hasContent, onClose]);

  const handleBackdropClick = useCallback(() => {
    if (!hasContent) onClose();
  }, [hasContent, onClose]);

  // Register on the shared Escape stack so ESC routes through the same
  // guarded-close path. When the discard confirm is open it pushes its own
  // handler on top, so ESC there means "keep editing" rather than discard.
  useEffect(() => {
    pushEscape(attemptClose);
    return () => popEscape(attemptClose);
  }, [attemptClose]);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={handleBackdropClick}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-job-title"
        className="relative bg-slate-800 rounded-xl shadow-2xl w-full max-w-lg mx-4 border border-slate-700"
        onClick={(e) => e.stopPropagation()}
        onPaste={handlePaste}
        {...dropHandlers}
      >
        {isDraggingFiles && <DropAffordance />}
        <div className="flex items-center justify-between pl-5 pr-3 pt-3.5 pb-2">
          <div className="min-w-0">
            <h3 id="new-job-title" className="text-[15px] font-semibold text-slate-100">New job</h3>
            {seed?.title && <p className="mt-0.5 truncate text-xs text-slate-400">{seed.title}</p>}
          </div>
          <button
            type="button"
            onClick={attemptClose}
            aria-label="Close"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-700/60 hover:text-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 pb-5 space-y-4">
          <div>
            {/* The frame is the field: the textarea scrolls inside it, and the
                attach and mic buttons sit on its foot, so neither can cover
                the text or its scrollbar. The frame carries the one focus
                ring — the textarea opts out of the global :focus-visible ring,
                which would draw a second box inside it. */}
            <div className="flex flex-col rounded-lg border border-slate-600 bg-slate-900 transition-colors focus-within:border-blue-300">
              <textarea
                ref={descriptionRef}
                value={description}
                onChange={(e) => dictation.edit(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void handleSubmit(); } }}
                placeholder="What should the agent do?"
                aria-label="Description"
                rows={5}
                autoFocus
                className="min-w-0 max-h-[50vh] bg-transparent text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 px-3 pt-2.5 pb-1 outline-none focus-visible:ring-0 focus-visible:ring-offset-0 resize-none"
              />
              <div className="flex items-center justify-between px-1.5 pb-1.5">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Attach files (or paste or drop them)"
                  className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-slate-400 hover:bg-slate-700/60 hover:text-slate-100 transition-colors"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  Attach files
                </button>
                {/* Any file type: images preview inline, the rest attach as downloads. */}
                <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileSelect} />
                <DictateButton dictation={dictation} fieldRef={descriptionRef} />
              </div>
            </div>
            <DictationError dictation={dictation} />
            {failed.length > 0 && (
              <p role="alert" className="mt-2 text-xs text-rose-300">
                Couldn’t upload {failed.join(', ')}. Try {failed.length === 1 ? 'it' : 'them'} again.
              </p>
            )}
            {(attachments.length > 0 || pending.length > 0) && (
              <div className="mt-3 flex flex-wrap gap-2">
                {attachments.map((att, i) => (
                  <div key={att.filename} className="relative group">
                    <TodoAttachmentThumb
                      attachment={att}
                      className="w-16 h-16 object-cover rounded-lg border border-slate-600 cursor-pointer"
                      onClick={() => setLightboxAttachment(att)}
                    />
                    <button
                      type="button"
                      onClick={() => setAttachments(prev => prev.filter((_, j) => j !== i))}
                      aria-label={`Remove ${att.filename}`}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full border border-slate-600 bg-slate-800 text-slate-300 hover:text-slate-100 flex items-center justify-center opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
                {pending.map((p) => (
                  <PendingAttachmentThumb
                    key={p.id}
                    upload={p}
                    onCancel={() => cancel(p.id)}
                    sizeClassName="w-16 h-16"
                  />
                ))}
              </div>
            )}
          </div>

          <div className="space-y-3">
            {coderOptions && coder && (
              <NewJobCoderSelect options={coderOptions} value={coder} onChange={setCoderChoice} />
            )}
            <label className="flex items-center gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={createAsTodo}
                onChange={(e) => setCreateAsTodoChoice(e.target.checked)}
                className="accent-blue-300 w-4 h-4"
              />
              <span className="text-[13px] text-slate-200">Track this job</span>
            </label>
            {seed?.deployLoop && (
              <label
                className={`flex items-center gap-2.5 select-none ${deployLoopPossible ? 'cursor-pointer' : 'cursor-not-allowed'}`}
                title={seed.deployLoop.unavailable
                  ?? (deployLoopPossible
                    ? `Merges the fix and deploys ${seed.deployLoop.environmentName} again. Each new failure goes back to this job, up to ${DEPLOY_FIX_LOOP_MAX_FAILURES} failed deploys.`
                    : 'Needs a tracked job on an isolated branch.')}
              >
                <input
                  type="checkbox"
                  checked={deployLoopOn}
                  disabled={!deployLoopPossible}
                  onChange={(e) => setDeployLoopChoice(e.target.checked)}
                  className="accent-blue-300 w-4 h-4 disabled:opacity-50 disabled:cursor-not-allowed"
                  data-testid="quick-task-deploy-loop"
                />
                <span className={`text-[13px] ${deployLoopPossible ? 'text-slate-200' : 'text-slate-400'}`}>
                  Deploy {seed.deployLoop.environmentName} until it works
                </span>
              </label>
            )}
            {hasBrowser && (
              <label
                className="flex items-center gap-2.5 cursor-pointer select-none"
                title="It can use your own browser, signed in as you. Your team can read what it does; only you can instruct it, and you approve what matters on your computer."
              >
                <input
                  type="checkbox"
                  checked={useBrowser}
                  onChange={(e) => setUseBrowser(e.target.checked)}
                  className="accent-blue-300 w-4 h-4"
                  data-testid="quick-task-use-browser"
                />
                <span className="text-[13px] text-slate-200">Use my browser</span>
              </label>
            )}
            {/* Isolated branch — only for a todo-backed job on a git-backed
                project, so it sits under that option, indented. What it does
                is the hover text; when GitHub is missing, the one line says
                what it needs and links to it. */}
            {createAsTodo && worktreeAvailable && (
              <div className="ml-[26px]">
                <label
                  className={`flex items-center gap-2.5 select-none ${branchAllowed ? 'cursor-pointer' : 'cursor-not-allowed'}`}
                  title={branchAllowed ? 'Works on its own git branch and opens a pull request. Off: edits the shared checkout.' : undefined}
                >
                  <input
                    type="checkbox"
                    checked={branchAllowed && useWorktree}
                    disabled={!branchAllowed}
                    onChange={(e) => chooseWorktree(e.target.checked)}
                    className="accent-blue-300 w-4 h-4 disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                  <span className={`text-[13px] ${branchAllowed ? 'text-slate-200' : 'text-slate-400'}`}>Run on an isolated branch</span>
                </label>
                {!branchAllowed && (
                  <p className="mt-1 ml-[26px] text-xs text-slate-400">
                    Needs GitHub.{' '}
                    <button
                      type="button"
                      onClick={() => { openProjectGithubSettings(projectId); onClose(); }}
                      className="font-medium text-blue-300 hover:text-blue-200"
                    >
                      Connect GitHub
                    </button>
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 px-5 py-3.5 border-t border-slate-700/70">
          {saveError
            ? <span role="alert" className="flex-1 min-w-0 truncate text-xs text-rose-300">{saveError}</span>
            : <span className="flex-1" />}
          <EditorButton onClick={attemptClose}>Cancel</EditorButton>
          {!seed?.deployLoop && (
            <EditorButton onClick={() => void handleSave()} disabled={uploading || saving || !(hasContent || dictation.listening)} busy={saving || (dictation.finishing && pressed === 'save')}>
              Save
            </EditorButton>
          )}
          <EditorButton
            primary
            onClick={() => void handleSubmit()}
            disabled={uploading}
            busy={dictation.finishing && pressed === 'start'}
          >
            Start job
          </EditorButton>
        </div>

        {lightboxAttachment && (
          <AttachmentLightbox attachment={lightboxAttachment} onClose={() => setLightboxAttachment(null)} />
        )}
      </div>

      {showDiscardConfirm && (
        <DiscardCreateTodoConfirm
          onCancel={() => setShowDiscardConfirm(false)}
          onConfirm={() => { setShowDiscardConfirm(false); draft.clear(); onClose(); }}
        />
      )}
    </div>
  );
};

export default QuickTaskModal;
