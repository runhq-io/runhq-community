import React, { useState, useRef, useEffect } from 'react';
import type { TodoAttachment, TodoVisibility } from '@runhq/server-protocol';
import { TodoAttachmentThumb, AttachmentLightbox } from './TodoView';
import { useDefaultTaskUseWorktree } from '../hooks/useDefaultTaskUseWorktree';
import { useFieldDictation } from '../hooks/useDictation';
import { useAutoGrowTextarea } from '../hooks/useAutoGrowTextarea';
import { useAttachmentUploads } from '../hooks/useAttachmentUploads';
import { useFileDrop } from '../hooks/useFileDrop';
import { DropAffordance } from './chat/AttachmentTray';
import { PendingAttachmentThumb } from './PendingAttachmentThumb';
import { DictateButton, DictationError } from './DictateButton';
import { useFormDraft } from '../stores/formDraftSync';
import { parseTodoFormDraft, type TodoFormDraft } from '../lib/formDrafts';
import {
  X,
  ChevronDown,
  Globe,
  Lock,
  Paperclip,
} from 'lucide-react';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './users/crmControls';

// ============================================================
// Create & start split button
// ============================================================

/**
 * A task is almost always created to be worked on, so starting it is THE action, and filing it
 * without a job is the rare alternative tucked under the chevron.
 */
const CreateAndStartButton: React.FC<{
  disabled: boolean;
  submitting: boolean;
  onStart: () => void;
  onCreateOnly: () => void;
}> = ({ disabled, submitting, onStart, onCreateOnly }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  return (
    <div ref={ref} className="relative flex w-full sm:w-auto">
      <button
        type="button"
        onClick={onStart}
        disabled={disabled}
        className={`${PRIMARY_BUTTON} flex-1 rounded-r-none`}
        title="Create and start (↵ in the title, ⌘↵ in the description)"
      >
        {submitting ? 'Creating…' : 'Create & start'}
      </button>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={disabled}
        aria-label="More create options"
        aria-haspopup="menu"
        aria-expanded={open}
        className={`${PRIMARY_BUTTON} rounded-l-none border-l border-slate-950/25 px-2`}
      >
        <ChevronDown className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 bottom-full z-50 mb-1 w-56 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl">
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); onCreateOnly(); }}
            className="flex w-full items-center px-3 py-2 text-left text-sm text-slate-200 transition-colors hover:bg-slate-700/60"
          >
            Create without starting
          </button>
        </div>
      )}
    </div>
  );
};

// ============================================================
// Create Todo Panel (inline, same layout as TodoDetailPanel)
// ============================================================

export const CreateTodoPanel: React.FC<{
  onClose: () => void;
  /**
   * Create the task. Resolves whether it was created: on `false` the form
   * stays as it is (and so does its saved draft) for the person to try again.
   */
  onCreate: (title: string | undefined, description?: string, attachments?: TodoAttachment[], visibility?: TodoVisibility, useWorktree?: boolean) => Promise<boolean>;
  onCreateAndAssign?: (title: string | undefined, description?: string, attachments?: TodoAttachment[], visibility?: TodoVisibility, useWorktree?: boolean) => Promise<boolean>;
  initialDescription?: string;
  projectName?: string;
  /** The project the task is created in; its saved draft is only shown there. */
  projectId?: string;
  defaultVisibility?: TodoVisibility;
  /** When true, show the "isolated branch" checkbox (git-backed project).
   * Hidden entirely when the project is not a git checkout. Whether it starts
   * checked is the server-wide `defaultTaskUseWorktree` setting. */
  worktreeAvailable?: boolean;
  /**
   * Whether the project's repo is connected to GitHub. The isolated-branch
   * option only delivers its value (a pull request for review) when connected,
   * so when this is explicitly `false` the checkbox is disabled + unchecked and
   * an inline "connect GitHub" prompt is shown. `undefined` (e.g. still loading,
   * or a caller that doesn't track it) leaves the checkbox enabled.
   */
  githubConnected?: boolean;
  /** Called when the user clicks the inline "connect" link in the disabled state. */
  onConnectGithub?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  channelOptions?: { id: string; name: string }[];
  defaultChannelId?: string;
  onTargetChannelChange?: (channelId: string) => void;
}> = ({ onClose, onCreate, onCreateAndAssign, initialDescription, projectName, projectId = '', defaultVisibility = 'private', worktreeAvailable = false, githubConnected, onConnectGithub, onDirtyChange, channelOptions, defaultChannelId, onTargetChannelChange }) => {
  // What the person typed survives a reload, a closed tab and a dropped
  // connection: the form opens on their last unsent task draft (one per
  // workspace and person, shown in the project it was written for), and every
  // change is written back — see formDraftSync.ts. A form opened pre-filled
  // (e.g. from selected text) shows that instead, and leaves the saved draft
  // alone until it is edited.
  const draft = useFormDraft<TodoFormDraft>('todo', {
    parse: parseTodoFormDraft,
    restore: !initialDescription,
    accepts: (d) => d.projectId === projectId,
    onRemote: (d) => applyDraft(d),
  });
  const restored = draft.initial;
  const [title, setTitle] = useState(restored?.title ?? '');
  const [description, setDescription] = useState(initialDescription || restored?.description || '');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    attachments,
    setAttachments,
    enqueue,
    pending: pendingUploads,
    cancel: cancelUpload,
    uploading,
    failed: failedUploads,
  } = useAttachmentUploads(
    (file, onProgress) => window.server.todos.uploadFile(file, file.name, onProgress),
    restored?.attachments,
  );
  const [lightboxAttachment, setLightboxAttachment] = useState<TodoAttachment | null>(null);
  // The person's own visibility pick (`null` until they make one, so the
  // channel's default keeps applying).
  const [visibilityChoice, setVisibilityChoice] = useState<TodoVisibility | null>(restored?.visibility ?? null);
  const visibility = visibilityChoice ?? defaultVisibility;
  // Server-wide default for the isolated-branch checkbox. Owners can turn it
  // off for workspaces where branch-per-task isn't the norm.
  const worktreeDefaultOn = useDefaultTaskUseWorktree();
  // `null` until the user touches the checkbox; once touched it is theirs — no
  // later input may move it.
  const [worktreeChoice, setWorktreeChoice] = useState<boolean | null>(restored?.useWorktree ?? null);
  const restoredTarget = restored?.channelId && channelOptions?.some((c) => c.id === restored.channelId)
    ? restored.channelId
    : null;
  const initialTarget = restoredTarget || defaultChannelId || channelOptions?.[0]?.id || '';
  const [targetChannelId, setTargetChannelId] = useState(initialTarget);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  // Grows with the text up to a cap, then scrolls inside; declared before
  // the dictation so a dictated result is revealed at its final height.
  useAutoGrowTextarea(descriptionRef, description);
  const dictation = useFieldDictation({ value: description, onChange: setDescription, fieldRef: descriptionRef });

  useEffect(() => {
    if (channelOptions && channelOptions.length > 0 && initialTarget) {
      onTargetChannelChange?.(initialTarget);
    }
    // report once on mount for the All-view default
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Both inputs resolve asynchronously — the project's git/GitHub link is fetched
  // after mount, and the server settings may not have hydrated yet (until they do,
  // `worktreeDefaultOn` optimistically reads `true`). So the checkbox is derived
  // from them rather than latched: it follows the default in either direction
  // until the user touches it, after which their choice is final. Latching "on"
  // would leave the box checked on a workspace whose owner disabled the default,
  // if the panel mounted before the settings arrived.
  const useWorktree = worktreeChoice ?? (worktreeAvailable && worktreeDefaultOn);

  // The draft of what the form holds. Choices left at their default are
  // stored as null so they keep following it; the channel only when there was
  // one to pick; a form with nothing typed or attached is no draft at all.
  function draftOf(f: Omit<TodoFormDraft, 'projectId' | 'channelId'> & { target: string }): TodoFormDraft | null {
    if (f.title.trim() === '' && f.description.trim() === '' && f.attachments.length === 0) return null;
    const { target, ...fields } = f;
    return { projectId, channelId: channelOptions && channelOptions.length > 0 ? target || null : null, ...fields };
  }

  // Another device wrote a later draft while this form was still untouched:
  // show it, and say what the form now holds.
  function applyDraft(d: TodoFormDraft | null): TodoFormDraft | null {
    const target = d?.channelId && channelOptions?.some((c) => c.id === d.channelId) ? d.channelId : targetChannelId;
    const next = {
      title: d?.title ?? '',
      description: d?.description ?? '',
      attachments: d?.attachments ?? [],
      visibility: d?.visibility ?? null,
      useWorktree: d?.useWorktree ?? null,
      target,
    };
    setTitle(next.title);
    setDescription(next.description);
    setAttachments(next.attachments);
    setVisibilityChoice(next.visibility);
    setWorktreeChoice(next.useWorktree);
    if (target !== targetChannelId) {
      setTargetChannelId(target);
      onTargetChannelChange?.(target);
    }
    return draftOf(next);
  }

  // Write every change through.
  const { save: saveDraft } = draft;
  useEffect(() => {
    saveDraft(draftOf({
      title,
      description,
      attachments,
      visibility: visibilityChoice,
      useWorktree: worktreeChoice,
      target: targetChannelId,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draftOf reads only projectId and channelOptions
  }, [saveDraft, projectId, channelOptions, title, description, attachments, visibilityChoice, worktreeChoice, targetChannelId]);

  // The isolated-branch option only delivers its value (a PR for review) when
  // the repo is connected to GitHub. When we know it's NOT connected, the
  // checkbox is disabled and forced off — both visually (below) and in the
  // submitted value (`effectiveUseWorktree`). `undefined` means "unknown / still
  // loading", which leaves the checkbox enabled.
  const branchAllowed = githubConnected !== false;
  const effectiveUseWorktree = branchAllowed && useWorktree;

  // Select pre-filled description text so user can see and optionally replace it
  useEffect(() => {
    if (initialDescription && descriptionRef.current) {
      descriptionRef.current.focus();
      descriptionRef.current.select();
    }
  }, [initialDescription]);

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
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    enqueue(files);
  };

  // Notify parent when the user has any unsaved content. Parent uses this to
  // gate close paths (ESC, backdrop, X button) behind a discard confirmation
  // so a stray ESC keystroke never destroys a draft. Compared against the
  // initial baseline so a pre-filled description only counts as dirty once
  // the user actually edits it.
  const baselineDescription = (initialDescription || '').trim();
  const isDirty =
    title.trim() !== '' ||
    description.trim() !== baselineDescription ||
    attachments.length > 0 ||
    visibility !== defaultVisibility;
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const handleSubmit = async (andAssign = false) => {
    const hasContent = title.trim() || description.trim() || attachments.length > 0 || dictation.listening;
    // Creating mid-upload would drop the files still in flight.
    if (!hasContent || submitting || uploading) return;
    // Mid-dictation, creating is Stop then create: the words still in flight
    // land first, and the whole of what was said goes.
    const finalDescription = await dictation.finish();
    // A second press while the last words land: the first one creates.
    if (finalDescription === null) return;
    const body = finalDescription.trim();
    if (!title.trim() && !body && attachments.length === 0) return;
    setSubmitting(true);
    setSubmitError(null);
    let created = false;
    try {
      created = andAssign && onCreateAndAssign
        ? await onCreateAndAssign(title.trim() || undefined, body || undefined, attachments.length ? attachments : undefined, visibility, effectiveUseWorktree)
        : await onCreate(title.trim() || undefined, body || undefined, attachments.length ? attachments : undefined, visibility, effectiveUseWorktree);
    } catch (err) {
      console.error('Failed to create task:', err);
    }
    if (created) {
      // Sent: nothing of this form should come back next time.
      draft.clear();
    } else {
      // Unreachable server or a refused create: what was typed stays on
      // screen (and in the draft) to send again.
      setSubmitError('Couldn’t create the job. What you wrote is kept — try again.');
    }
    setSubmitting(false);
  };

  // A live dictation is words on their way into the description.
  const canSubmit = !!(title.trim() || description.trim() || dictation.listening) && !submitting && !uploading;
  const startsByDefault = !!onCreateAndAssign;
  // Where this person can start jobs, the submit keys (↵ in the title, ⌘↵ in
  // the description) start the task; otherwise they create only. There is no
  // second shortcut: Shift held with them changes nothing, so a stray
  // Ctrl+Shift+↵ still does what Ctrl+↵ does.
  const submit = () => handleSubmit(startsByDefault);

  return (
    <div className="text-roomy relative flex flex-col h-full min-h-0 bg-slate-900" onPaste={handlePaste} {...dropHandlers}>
      {isDraggingFiles && <DropAffordance />}
      {/* Header: what this is, where it goes */}
      <div className="flex shrink-0 items-start gap-3 px-6 pt-5 pb-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[17px] font-semibold leading-snug tracking-tight text-slate-100">New ticket</h2>
          {projectName && <p className="mt-0.5 truncate text-xs text-slate-400">in {projectName}</p>}
        </div>
        {channelOptions && channelOptions.length > 0 && (
          <select
            data-testid="create-todo-channel-select"
            aria-label="Channel"
            value={targetChannelId}
            onChange={(e) => { setTargetChannelId(e.target.value); onTargetChannelChange?.(e.target.value); }}
            className="h-8 max-w-[12rem] shrink-0 rounded-lg border border-slate-600 bg-slate-900 px-2.5 text-xs text-slate-200 focus:border-blue-300 focus:outline-none"
            style={{ colorScheme: 'dark' }}
          >
            {channelOptions.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        )}
        <button onClick={onClose} className="shrink-0 rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100" title="Cancel" aria-label="Cancel">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable body — everything between the fixed header and the pinned
          action footer. min-h-0 lets this flex child actually shrink so the
          overflow can scroll instead of being clipped by the modal shell. */}
      <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-5 space-y-3">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
          placeholder="Title (optional)"
          aria-label="Title"
          className="h-10 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-[15px] font-medium text-slate-100 placeholder:font-normal placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
        />

        {/* The frame is the field; the textarea scrolls inside it and the
            mic sits beside it, so it can never cover the scrollbar. The frame
            carries the one focus ring — the textarea opts out of the global
            :focus-visible ring, which would draw a second box inside it. */}
        <div>
          <div className="flex items-end rounded-lg border border-slate-600 bg-slate-900 pr-1.5 pb-1.5 transition-colors focus-within:border-blue-300">
            <textarea
              ref={descriptionRef}
              autoFocus
              data-autofocus
              value={description}
              onChange={(e) => dictation.edit(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } }}
              placeholder="Add a description…"
              aria-label="Description"
              rows={5}
              className="flex-1 min-w-0 max-h-[50vh] bg-transparent text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 pl-3 pr-1 py-2.5 outline-none focus-visible:ring-0 focus-visible:ring-offset-0 resize-none"
            />
            <DictateButton dictation={dictation} fieldRef={descriptionRef} disabled={submitting} />
          </div>
          <DictationError dictation={dictation} />
        </div>

        {failedUploads.length > 0 && (
          <p role="alert" className="text-xs text-rose-300">
            Couldn’t upload {failedUploads.join(', ')}. Try {failedUploads.length === 1 ? 'it' : 'them'} again.
          </p>
        )}
        {(attachments.length > 0 || pendingUploads.length > 0) && (
          <div className="flex flex-wrap gap-2">
            {attachments.map((att, i) => (
              <div key={att.filename} className="relative group">
                <TodoAttachmentThumb
                  attachment={att}
                  className="w-20 h-20 object-cover rounded-lg border border-slate-700 cursor-pointer"
                  onClick={() => setLightboxAttachment(att)}
                />
                <button
                  type="button"
                  onClick={() => setAttachments(prev => prev.filter((_, j) => j !== i))}
                  aria-label="Remove attachment"
                  className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-slate-700 ring-1 ring-slate-600 rounded-full flex items-center justify-center text-slate-200 opacity-0 group-hover:opacity-100 hover:bg-rose-300 hover:text-slate-950 transition"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
            {pendingUploads.map((p) => (
              <PendingAttachmentThumb
                key={p.id}
                upload={p}
                onCancel={() => cancelUpload(p.id)}
                sizeClassName="w-20 h-20"
              />
            ))}
          </div>
        )}
        {lightboxAttachment && <AttachmentLightbox attachment={lightboxAttachment} onClose={() => setLightboxAttachment(null)} />}

        {/* Attach · who sees it · where the work runs — one row of choices.
            Task TYPE used to sit here too — Regular / Delayed / Scheduled.
            Scheduling a recurring piece of work is now an AGENT CHAT
            automation (it survives the workspace suspending, which a
            task-scheduler tick on this box never could), so a task is a task. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Attach files — or paste or drop them"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-slate-300 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
          >
            <Paperclip className="w-3.5 h-3.5" aria-hidden />
            Attach
          </button>
          <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileSelect} />

          <div role="radiogroup" aria-label="Visibility" className="flex items-center gap-1">
            {([['private', 'Private', Lock], ['public', 'Public', Globe]] as const).map(([id, label, Icon]) => {
              const selected = visibility === id;
              const selectedClasses = id === 'public'
                ? 'bg-emerald-900/40 text-emerald-200 ring-emerald-300/50'
                : 'bg-blue-900/50 text-slate-100 ring-blue-300/70';
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setVisibilityChoice(id)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium ring-1 ring-inset transition-colors ${selected ? selectedClasses : 'text-slate-400 ring-slate-700 hover:text-slate-200 hover:ring-slate-600'}`}
                  title={id === 'public' ? 'Visible on the public project page' : 'Visible only inside the workspace'}
                >
                  <Icon className="w-3.5 h-3.5" aria-hidden />
                  {label}
                </button>
              );
            })}
          </div>

          {/* Isolated worktree (git-backed projects only) */}
          {worktreeAvailable && (
            <label
              className={`inline-flex items-center gap-2 select-none text-xs ${branchAllowed ? 'cursor-pointer text-slate-300' : 'cursor-not-allowed text-slate-500'}`}
              title={branchAllowed ? 'Works on its own git branch and opens a pull request. Off: edits the shared checkout.' : undefined}
            >
              <input
                type="checkbox"
                checked={effectiveUseWorktree}
                disabled={!branchAllowed}
                onChange={(e) => setWorktreeChoice(e.target.checked)}
                className="h-4 w-4 rounded border-slate-600 bg-slate-900 text-blue-300 focus:ring-blue-300 focus:ring-offset-0 disabled:cursor-not-allowed disabled:opacity-50"
              />
              <span>Run on an isolated branch</span>
            </label>
          )}
        </div>
        {worktreeAvailable && !branchAllowed && (
          <p className="text-xs text-slate-400">
            Isolated branches need GitHub.{' '}
            {onConnectGithub && (
              <button type="button" onClick={onConnectGithub} className="text-blue-300 hover:text-blue-200">
                Connect GitHub
              </button>
            )}
          </p>
        )}
      </div>{/* end scrollable body */}

      {/* Pinned action footer — always visible so the user never has to scroll
          to reach Create task / Create & start. */}
      <div className="shrink-0 border-t border-slate-700/70 px-6 py-4">
        {submitError && (
          <p role="alert" className="mb-3 text-xs text-rose-300">{submitError}</p>
        )}
        <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-end">
          {startsByDefault ? (
            <CreateAndStartButton
              disabled={!canSubmit}
              // Busy from the press: while the dictation's last words land, then while it creates.
              submitting={submitting || dictation.finishing}
              onStart={() => handleSubmit(true)}
              onCreateOnly={() => handleSubmit(false)}
            />
          ) : (
            <button
              type="button"
              onClick={() => handleSubmit()}
              disabled={!canSubmit}
              title="Create (↵ in the title, ⌘↵ in the description)"
              className={PRIMARY_BUTTON}
            >
              {submitting || dictation.finishing ? 'Creating…' : 'Create task'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
