import type { MemberCommitActivityResponse, MemberCommitBucket } from '@runhq/server-protocol';
import { runGit } from './git/gitExec.js';
import type { CommitAuthorMember } from '../edition/memberDirectory.js';

export type CommitGranularity = 'day' | 'week' | 'month';

interface ReportProject {
  id: string;
  name: string;
  startingFolder?: string | null;
  baseBranch?: string | null;
  github?: { defaultBranch?: string | null } | null;
}

export interface MemberCommitActivityDeps {
  serverId: string;
  projectService: { list(serverId: string): ReportProject[] };
  worktreeManager: {
    resolveBaseBranch(repoPath: string, preferred: string | null): Promise<string | null>;
    baseMeasureRef(repoPath: string, baseBranch: string): Promise<string | null>;
  };
  identities: {
    refresh(): Promise<void>;
    memberForEmail(email: string | null | undefined): CommitAuthorMember | null;
  };
}

const FIELD = '\x1f';
const RECORD = '\x1e';

/**
 * UTC period start of `ms` as YYYY-MM-DD, matching Postgres
 * `date_trunc(<granularity>, ts AT TIME ZONE 'UTC')::date` — the BE's task
 * activity buckets — so commit and activity series share their x-axis.
 */
export function periodKey(ms: number, granularity: CommitGranularity): string {
  const d = new Date(ms);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  let day = d.getUTCDate();
  if (granularity === 'month') {
    day = 1;
  } else if (granularity === 'week') {
    // ISO week: Monday start. getUTCDay(): Sunday = 0.
    const monday = new Date(Date.UTC(y, m, day - ((d.getUTCDay() + 6) % 7)));
    y = monday.getUTCFullYear();
    m = monday.getUTCMonth();
    day = monday.getUTCDate();
  }
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Who committed how much, per period, across the workspace's projects.
 *
 * Counts what landed: non-merge commits reachable from each project's base
 * branch (measured where the Git tab measures it — `origin/<base>` when it
 * exists), by author date. That is GitHub's Contributors definition, and it
 * neither counts unmerged job branches nor double-counts a merge commit.
 *
 * Authors resolve to members through the member directory — the same
 * identities coders commit as (see gitIdentityEnv) — so a member's commits key
 * by their cloud user id, like their task activity. Anyone else is keyed by
 * their (mailmapped) email.
 */
export class MemberCommitActivityService {
  constructor(private readonly deps: MemberCommitActivityDeps) {}

  /** `projectId` scopes the count to that project's repository; omitted, every project's. */
  async activity(
    startMs: number,
    endMs: number,
    granularity: CommitGranularity,
    projectId?: string,
  ): Promise<MemberCommitActivityResponse> {
    await this.deps.identities.refresh();

    const seenFolders = new Set<string>();
    const seenShas = new Set<string>();
    const unreadableProjects: string[] = [];
    // period → author key → entry
    const byPeriod = new Map<string, Map<string, { userId: string; userName: string; commits: number }>>();

    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      if (projectId && project.id !== projectId) continue;
      const folder = project.startingFolder;
      if (!folder || seenFolders.has(folder)) continue;
      seenFolders.add(folder);

      let ref: string | null;
      try {
        const base = await this.deps.worktreeManager.resolveBaseBranch(
          folder,
          project.baseBranch ?? project.github?.defaultBranch ?? null,
        );
        ref = base ? await this.deps.worktreeManager.baseMeasureRef(folder, base) : null;
      } catch {
        ref = null;
      }
      // No base branch resolves: the folder is not a repository (or has no
      // commits) — nothing to count, not a failure.
      if (!ref) continue;

      let stdout: string;
      try {
        stdout = await runGit(folder, [
          'log',
          '--no-merges',
          // Committer date ≥ author date, so this prunes the walk without
          // dropping any commit authored inside the window.
          `--since=${new Date(startMs).toISOString()}`,
          `--format=%H${FIELD}%at${FIELD}%aN${FIELD}%aE${RECORD}`,
          ref,
          '--',
        ]);
      } catch (err) {
        console.warn(`[MemberCommitActivity] could not read ${project.name}'s history:`, err instanceof Error ? err.message : err);
        unreadableProjects.push(project.name);
        continue;
      }

      for (const record of stdout.split(RECORD)) {
        const [sha, atSec, authorName, authorEmail] = record.trim().split(FIELD);
        if (!sha || seenShas.has(sha)) continue;
        const at = Number(atSec) * 1000;
        if (!Number.isFinite(at) || at < startMs || at > endMs) continue;
        seenShas.add(sha);

        const member = this.deps.identities.memberForEmail(authorEmail);
        const email = (authorEmail ?? '').toLowerCase();
        const userId = member?.userId ?? `git:${email}`;
        const userName = member?.displayName ?? (authorName || email || 'Unknown');

        const period = periodKey(at, granularity);
        let members = byPeriod.get(period);
        if (!members) byPeriod.set(period, (members = new Map()));
        const entry = members.get(userId);
        if (entry) entry.commits += 1;
        else members.set(userId, { userId, userName, commits: 1 });
      }
    }

    const buckets: MemberCommitBucket[] = Array.from(byPeriod.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, members]) => ({ period, members: Array.from(members.values()) }));

    return { buckets, unreadableProjects };
  }
}
