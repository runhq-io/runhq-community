/**
 * usePreviousProjectShortcut — Ctrl+Shift+P switches back to the previously
 * shown project.
 *
 * Lived in the project picker; moved here when the picker went (the pane
 * lists every project now). Global, so it works wherever the focus is. The
 * previous project is resolved at keypress time from the store, so a stale
 * render can never send the user to the wrong one.
 */
import { useEffect } from 'react';
import { useProjectStore } from '@runhq/ui';
import { findPreviousProjectId } from '../navbar/previousProject';

export function usePreviousProjectShortcut(openProject: ((projectId: string) => void) | undefined): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.key !== 'P' && e.key !== 'p') return;
      const { projects, selectedProjectId, projectVisits, selectProject } = useProjectStore.getState();
      const previousId = findPreviousProjectId(projects, selectedProjectId, projectVisits);
      if (!previousId) return;
      e.preventDefault();
      // Same path as clicking the project's rows in the pane; fall back to a
      // plain selection when no navigation is wired (no server yet).
      if (openProject) openProject(previousId);
      else selectProject(previousId);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openProject]);
}
