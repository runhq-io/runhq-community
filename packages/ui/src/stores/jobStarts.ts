/**
 * Jobs being started by this client, before the server has answered.
 *
 * Starting a job is several round trips — file its task, maybe arm "Deploy
 * until it works", create the job — and the New job dialog used to sit on
 * "Starting…" through all of them. Now the dialog hands the whole sequence to
 * {@link startJobInBackground} and closes at once; the Jobs list shows the
 * start as a row of its own (title + "Starting…") until the job exists, when
 * the real row takes its place. A start that fails stays in the list with the
 * reason and Retry, so nothing typed is lost to a closed dialog.
 *
 * The sequence itself is the caller's (`run`): which steps a start takes
 * differs between the web and the mobile app, and between a seeded and a plain
 * start. This store only owns that it is happening, so it outlives the dialog
 * that began it.
 */

import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

export interface JobStart {
  /** Local id of this start (never a job id). */
  key: string;
  projectId: string;
  /** What the row shows: the task title the job will carry. */
  title: string;
  /** When Start was pressed. */
  startedAt: number;
  state: 'starting' | 'failed';
  /** Why it failed, in words; null while starting. */
  error: string | null;
  /** The failed start can be put back into the New job dialog to change. */
  editable: boolean;
}

export interface JobStartSpec {
  projectId: string;
  title: string;
  /**
   * Performs the start and resolves the new job's id. Rejects with an Error
   * whose message is what the row should say. Called again by Retry, so it
   * must carry its own progress (a task already filed is reused, not filed
   * twice).
   */
  run: () => Promise<string>;
  /** The job exists (its row is in the job store). */
  onStarted?: (jobId: string) => void;
  /**
   * Puts what was typed back into the New job dialog and opens it. Offered on
   * a failed start only while `canEdit()` says so — once its task is filed,
   * starting from the dialog again would file a second one; Retry is the way.
   */
  edit?: () => void;
  canEdit?: () => boolean;
}

interface JobStartsState {
  starts: ReadonlyMap<string, JobStart>;
}

export const useJobStartsStore = create<JobStartsState>()(() => ({ starts: new Map() }));

/** What each start runs, by key — functions stay out of rendered state. */
const specs = new Map<string, JobStartSpec>();
let seq = 0;

function put(key: string, patch: Partial<JobStart> | null): void {
  useJobStartsStore.setState((s) => {
    const starts = new Map(s.starts);
    if (patch === null) {
      starts.delete(key);
    } else {
      const prev = starts.get(key);
      if (!prev) return s;
      starts.set(key, { ...prev, ...patch });
    }
    return { starts };
  });
}

async function execute(key: string): Promise<void> {
  const spec = specs.get(key);
  if (!spec) return;
  put(key, { state: 'starting', error: null, editable: false });
  let jobId: string;
  try {
    jobId = await spec.run();
  } catch (err) {
    // Cleared (server switch, dismissed) while in flight: nothing to report on.
    if (!specs.has(key)) return;
    put(key, {
      state: 'failed',
      error: err instanceof Error && err.message ? err.message : 'Couldn’t start the job.',
      editable: !!spec.edit && (spec.canEdit?.() ?? true),
    });
    return;
  }
  if (!specs.has(key)) return;
  specs.delete(key);
  put(key, null);
  spec.onStarted?.(jobId);
}

/** Begin a start; returns its key. The caller can close its dialog now. */
export function startJobInBackground(spec: JobStartSpec): string {
  const key = `job-start-${Date.now().toString(36)}-${(seq++).toString(36)}`;
  specs.set(key, spec);
  useJobStartsStore.setState((s) => {
    const starts = new Map(s.starts);
    starts.set(key, {
      key,
      projectId: spec.projectId,
      title: spec.title,
      startedAt: Date.now(),
      state: 'starting',
      error: null,
      editable: false,
    });
    return { starts };
  });
  void execute(key);
  return key;
}

/** Run a failed start again. A start still in flight is left alone. */
export function retryJobStart(key: string): void {
  if (useJobStartsStore.getState().starts.get(key)?.state !== 'failed') return;
  void execute(key);
}

/** Drop a failed start from the list. */
export function dismissJobStart(key: string): void {
  if (useJobStartsStore.getState().starts.get(key)?.state !== 'failed') return;
  specs.delete(key);
  put(key, null);
}

/** Put a failed start back into the New job dialog, and drop its row. */
export function editJobStart(key: string): void {
  const start = useJobStartsStore.getState().starts.get(key);
  const spec = specs.get(key);
  if (start?.state !== 'failed' || !start.editable || !spec?.edit) return;
  specs.delete(key);
  put(key, null);
  spec.edit();
}

/** Forget every start (the workspace connection changed). */
export function clearJobStarts(): void {
  specs.clear();
  useJobStartsStore.setState({ starts: new Map() });
}

/** A project's starts, newest first. */
export const useJobStartsByProject = (projectId: string): JobStart[] =>
  useJobStartsStore(useShallow((s) =>
    Array.from(s.starts.values())
      .filter((st) => st.projectId === projectId)
      .sort((a, b) => b.startedAt - a.startedAt),
  ));
