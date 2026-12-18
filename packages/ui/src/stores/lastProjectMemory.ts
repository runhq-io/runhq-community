/**
 * lastProjectMemory — per-server memory of the project the user last had open,
 * so switching away to another workspace and coming back re-opens the SAME
 * project instead of whichever one happens to sort first.
 *
 * Why its own key rather than the general `runhq:last-view:<serverId>` one:
 * that key means "the last thing selected, of any kind" and is written by four
 * stores (project, job, channel, agent-entity). The tab shell's entry seed only
 * accepts `{type:'project'}`, so opening a job inside a project — the Jobs tab
 * is the default view, so this is the normal case — overwrote the memory with
 * `{type:'job'}` and the restore silently degraded to "first project by
 * sortOrder". Two concerns sharing one slot; they now have one each. The
 * general key still serves the mobile single-selection shell, which genuinely
 * wants the last selection whatever its type.
 *
 * Access goes through `platform().storage`, never the browser's local-storage
 * global directly: in RunHQ desktop that adapter is a filesystem-backed
 * store, so the raw web-only read the seed used to do could never see what
 * selection wrote — the restore was dead on desktop regardless of the clobber
 * described above.
 */
import { platform } from '../platform';

const key = (serverId: string) => `runhq:last-project:${serverId}`;

/**
 * The pre-split key. Read-only here, purely so an upgrading user whose memory
 * still lives there keeps their last project on the first run after this ships.
 */
const legacyKey = (serverId: string) => `runhq:last-view:${serverId}`;

/**
 * Record the project the user is now in for this server. Fire-and-forget: UI
 * persistence is best-effort and must never block or fail a selection.
 */
export function rememberLastProject(serverId: string, projectId: string): void {
  void platform().storage.set(key(serverId), projectId).catch(() => {});
}

/**
 * The project to re-open for this server, or null if there is nothing to
 * restore. Callers must still check the id against the live project list —
 * a remembered project may have been deleted (see `resolveEntryProject`).
 */
export async function readLastProject(serverId: string): Promise<string | null> {
  try {
    const stored = await platform().storage.get(key(serverId));
    if (stored) return stored;
    const legacy = await platform().storage.get(legacyKey(serverId));
    if (!legacy) return null;
    const parsed = JSON.parse(legacy) as { type?: string; id?: unknown };
    return parsed?.type === 'project' && typeof parsed.id === 'string' ? parsed.id : null;
  } catch {
    // Missing, unreadable or malformed storage degrades to "nothing remembered".
    return null;
  }
}

export interface EntryProjectInput {
  /** Project named by the URL being entered, if any — a deep link. */
  urlProjectId?: string;
  /** What `readLastProject` returned for this server. */
  rememberedProjectId?: string | null;
  /** Whether a project id is present in the freshly hydrated project list. */
  exists: (projectId: string) => boolean;
  /** First project by sort order — the fallback for a first-ever visit. */
  firstProjectId?: string;
}

/**
 * Which project a server entry should select. Explicit intent in the URL wins,
 * then the remembered project, then the first one. Ids that no longer exist are
 * skipped at every step rather than selected and rendered as an empty shell.
 */
export function resolveEntryProject({
  urlProjectId,
  rememberedProjectId,
  exists,
  firstProjectId,
}: EntryProjectInput): string | undefined {
  if (urlProjectId && exists(urlProjectId)) return urlProjectId;
  if (rememberedProjectId && exists(rememberedProjectId)) return rememberedProjectId;
  return firstProjectId;
}
