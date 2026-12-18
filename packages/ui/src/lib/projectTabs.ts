import type { Project, ProjectTabEntry, PrPreviewStartCommand } from '@runhq/server-protocol';
import { useChannelStore } from '../stores/channelStore';

/** Stable id for the legacy single PR-preview command seeded into the list. */
const LEGACY_PR_PREVIEW_START_ID = 'pr-preview-start';

/**
 * Resolve the project's PR-preview start commands into an editable list.
 *
 * Prefers the `prPreviewStartCommands` array. For rows written before the array
 * existed, the legacy single `prPreviewStartCommand` is seeded as one entry with
 * a stable id (so dirty-tracking against this resolved value is order/id-stable).
 * Projects with neither configured resolve to an empty list.
 */
export function resolveProjectPrPreviewStartCommands(project: Project): PrPreviewStartCommand[] {
  const list = project.prPreviewStartCommands;
  if (Array.isArray(list) && list.length > 0) {
    return list.map((c) => ({ ...c }));
  }
  const legacy = (project.prPreviewStartCommand || '').trim();
  if (legacy) return [{ id: LEGACY_PR_PREVIEW_START_ID, command: legacy }];
  return [];
}

const FALLBACK: ProjectTabEntry[] = [{ id: 'folder', type: 'folder' }];

/**
 * Resolve the project's tab strip. Projects with no tabs show just the Folder
 * tab. The legacy `activity` intrinsic is filtered out. The `folder` tab is
 * moved to the end so browser/terminal tabs lead; all other order preserved.
 */
export function resolveProjectTabs(project: Project): ProjectTabEntry[] {
  const t = project.tabs;
  if (Array.isArray(t) && t.length > 0) {
    const stripped = t.filter((e) => e.type !== 'activity');
    if (stripped.length === 0) return FALLBACK.map((e) => ({ ...e }));
    const folders = stripped.filter((e) => e.type === 'folder');
    const rest = stripped.filter((e) => e.type !== 'folder');
    return [...rest, ...folders];
  }
  return FALLBACK.map((e) => ({ ...e }));
}

/** The project's hidden files "workspace channel" — owns ephemeral terminal/browser instances. */
export function findProjectFilesChannelId(projectId: string): string | null {
  const channels = useChannelStore.getState().channels;
  for (const ch of channels.values()) {
    if (ch.projectId === projectId && (ch.type === 'files' || ch.name === 'files')) return ch.id;
  }
  return null;
}

/** Reactive counterpart — re-renders when the files channel hydrates. */
export function useProjectFilesChannelId(projectId: string): string | null {
  return useChannelStore((state) => {
    for (const ch of state.channels.values()) {
      if (ch.projectId === projectId && (ch.type === 'files' || ch.name === 'files')) return ch.id;
    }
    return null;
  });
}
