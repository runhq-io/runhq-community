/**
 * seedEntryProject — pick and select the project a workspace entry opens.
 *
 * Lives outside ServerPage because the decision is asynchronous: the project
 * the user last had open here is read through the platform storage adapter
 * (a filesystem store behind IPC in RunHQ desktop), and everything
 * around an await needs care that is easy to get wrong buried inside a 2,000
 * line component — and impossible to test there:
 *
 *   - the URL is re-read AFTER the read resolves, because a back/forward or a
 *     deep link can land mid-flight; deciding from the pre-await pathname would
 *     seed the wrong project and make the routing layer replace the URL the
 *     user just navigated to;
 *   - the caller can abandon the seed via `isCancelled` when its connection
 *     generation is superseded (a second workspace switch), so a late read
 *     can't push a project into a workspace the user already left.
 */
import { useProjectStore, readLastProject, resolveEntryProject } from '@runhq/ui';
import { parseTabPath } from './serverPath';

export interface SeedEntryProjectOptions {
  serverId: string;
  /** The LIVE pathname — called after the storage read, never captured before it. */
  getPathname: () => string;
  /** True once this initialization generation has been superseded or torn down. */
  isCancelled: () => boolean;
}

/**
 * Select the entry project and return its id, or null when nothing was
 * selected (no projects on this workspace, or the seed was abandoned).
 */
export async function seedEntryProject({
  serverId,
  getPathname,
  isCancelled,
}: SeedEntryProjectOptions): Promise<string | null> {
  const rememberedProjectId = await readLastProject(serverId);
  if (isCancelled()) return null;

  const projects = useProjectStore.getState();
  const seedProjectId = resolveEntryProject({
    urlProjectId: parseTabPath(serverId, getPathname()).projectId,
    rememberedProjectId,
    exists: (id) => projects.projects.has(id),
    firstProjectId: projects.getProjectList()[0]?.id,
  });
  if (!seedProjectId) return null;

  useProjectStore.getState().selectProject(seedProjectId);
  return seedProjectId;
}
