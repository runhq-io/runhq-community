/**
 * findPreviousProjectId — resolves "the project shown previously": the most
 * recently visited project (per the picker's last-visited map) that is NOT the
 * currently selected one. Drives the picker's small "previous" row label and
 * the Ctrl+Shift+P switch-back shortcut.
 *
 * Pure so it can be unit-tested and shared by the label render and the
 * keydown handler without drift.
 */
import type { Project } from '@runhq/server-protocol';

export function findPreviousProjectId(
  projects: Map<string, Project>,
  selectedProjectId: string | null,
  projectVisits: Record<string, number>,
): string | null {
  let previousId: string | null = null;
  let previousVisit = 0;
  for (const [id, visitedAt] of Object.entries(projectVisits)) {
    if (id === selectedProjectId) continue;
    // Stale visit records can outlive their project (deletion) — skip them.
    if (!projects.has(id)) continue;
    if (visitedAt > previousVisit) {
      previousId = id;
      previousVisit = visitedAt;
    }
  }
  return previousId;
}
