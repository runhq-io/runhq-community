import { create } from 'zustand';
import type { CoderPaneViewStatus } from './terminalPane';
import type { CoderPaneView } from './coderPaneView';

/**
 * The job's coder pane as its header's [⋯] menu sees it. The pane holds which
 * view it shows (useCoderPaneSwitch); the menu that moves it lives in the job's
 * header, a long way up a different branch of the tree on both hosts. So the
 * pane publishes itself here by job, and the menu reads it. No pane mounted (a
 * job with no live coder terminal, or no chat backend): no row.
 */
export interface CoderPaneControl {
  view: CoderPaneViewStatus;
  chatDisabled: boolean;
  terminalDisabled: boolean;
  /** Why the Formatted view cannot be opened now, or null. */
  blocker: string | null;
  /** Bring the pane on screen, showing this view. */
  show: (view: CoderPaneView) => void;
}

interface CoderPaneControlState {
  panes: Record<string, CoderPaneControl>;
  publish: (jobId: string, control: CoderPaneControl) => void;
  /** The pane that published `show` is going away. A newer pane for the job keeps its entry. */
  withdraw: (jobId: string, show: CoderPaneControl['show']) => void;
}

export const useCoderPaneControlStore = create<CoderPaneControlState>((set) => ({
  panes: {},
  publish: (jobId, control) => set((s) => ({ panes: { ...s.panes, [jobId]: control } })),
  withdraw: (jobId, show) =>
    set((s) => {
      if (s.panes[jobId]?.show !== show) return s;
      const { [jobId]: _gone, ...rest } = s.panes;
      return { panes: rest };
    }),
}));

/** Job `jobId`'s coder pane, or null when none is mounted. */
export const useCoderPaneControl = (jobId: string | null | undefined): CoderPaneControl | null =>
  useCoderPaneControlStore((s) => (jobId ? s.panes[jobId] ?? null : null));

export interface CoderPaneMenuRow {
  /** The view the row switches to. */
  target: CoderPaneView;
  disabled: boolean;
  /** Why it is disabled, when there is something to say. */
  reason: string | null;
}

/** The menu's one row: the view that is not on screen. */
export function coderPaneMenuRow(control: CoderPaneControl): CoderPaneMenuRow {
  if (control.view === 'chat' || control.view === 'settling') {
    return { target: 'terminal', disabled: control.terminalDisabled, reason: null };
  }
  return { target: 'chat', disabled: control.chatDisabled, reason: control.chatDisabled ? control.blocker : null };
}
