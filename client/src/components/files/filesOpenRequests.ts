/**
 * "Open this file in Files" — asked from anywhere, answered by the project's
 * Files tool.
 *
 * The asker (a file link in chat) and the answerer (the Files pane) are not
 * mounted together: the click navigates to the Files tab, and the pane may
 * only mount because of it. So the request is held here, keyed by the
 * project whose Files tool should open it, until that pane takes it.
 */
import { create } from 'zustand';

/** A file to open: an absolute path on the workspace, and optionally a 1-based line. */
export interface FilesOpenRequest {
  path: string;
  line?: number;
}

interface FilesOpenRequestState {
  /** projectId → the newest file asked for there, not yet opened. */
  requests: Map<string, FilesOpenRequest>;
  request(projectId: string, file: FilesOpenRequest): void;
  /**
   * The pane opened `file`. Only that exact request is dropped, so one made
   * while the pane was opening the previous is not lost.
   */
  consume(projectId: string, file: FilesOpenRequest): void;
}

export const useFilesOpenRequestStore = create<FilesOpenRequestState>((set) => ({
  requests: new Map(),
  request: (projectId, file) =>
    set((state) => {
      const requests = new Map(state.requests);
      // A fresh object even for the same file: clicking a link again is a new
      // request, and the pane keys its effect on identity.
      requests.set(projectId, { ...file });
      return { requests };
    }),
  consume: (projectId, file) =>
    set((state) => {
      if (state.requests.get(projectId) !== file) return state;
      const requests = new Map(state.requests);
      requests.delete(projectId);
      return { requests };
    }),
}));
