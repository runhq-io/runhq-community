import type { AutoMergeStatus, AutoMergeTrustGap, PrAudit, ProjectGithubLink, TodoSourceType } from '@runhq/server-protocol';

/**
 * How the job header words what "Merge when ready" is doing with this job's
 * pull request — from the server's own {@link AutoMergeStatus}, plus the PR's
 * live audit for the detail of an audit wait (running, failed and being fixed,
 * errored). Pure, so every state the header can be in is tested in words.
 *
 * Every state that is waiting on something says what, and every state a person
 * can move along carries the action that does it.
 */

/** What a person can do from the chip's popover. */
export type AutoMergeAction =
  | 'open_audit'        // the audit's findings, on the Pull Requests tab
  | 'fix_audit'         // start the coder on the findings
  | 'mark_task_done'    // the one thing auto-merge waits for after the job
  | 'open_settings'     // Settings › Jobs › Automation — whose work merges itself
  | 'resolve_conflicts' // start the coder on a rebase
  | 'retry'             // ask auto-merge to try again now
  | 'open_on_github';   // GitHub's own page says why it refused

export type AutoMergeTone = 'waiting' | 'attention' | 'merging';

export interface AutoMergeStatusView {
  tone: AutoMergeTone;
  /** The chip's words. */
  label: string;
  /** The popover's first line: what auto-merge will do. */
  headline: string;
  /** Why — what it is waiting for, or what stopped it. */
  detail: string;
  actions: AutoMergeAction[];
}

export interface AutoMergeStatusViewInput {
  status: AutoMergeStatus | null | undefined;
  /** The PR's latest audit (live from the audit store). */
  audit: Pick<PrAudit, 'status' | 'verdict' | 'headSha' | 'issues' | 'error' | 'autoFixStopped'> | null | undefined;
  /** The PR's current head, to tell an audit of this commit from an older one. */
  prHeadSha: string | null | undefined;
  link: Pick<ProjectGithubLink, 'autoFixEnabled' | 'autoResolveConflictsEnabled'> | null | undefined;
  /** Member id → name; an id with no name is shown as "someone not in the directory". */
  nameOf: (userId: string) => string | null;
  /** Formats an epoch-ms time relative to now ("in 3 min"). */
  relative: (at: number) => string;
}

const HOLDS_NOTHING = new Set<AutoMergeStatus['decision']>(['off', 'no_job', 'no_pr', 'merged']);

function issuesPhrase(audit: AutoMergeStatusViewInput['audit']): string {
  const n = audit?.issues?.length ?? 0;
  return n === 1 ? '1 issue' : n > 1 ? `${n} issues` : 'issues';
}

/** GitHub's reasons come with or without a full stop; the sentence after needs one. */
function sentence(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "<these> never merge themselves." — widget tickets are worded on their own. */
const SOURCE_TASKS: Record<TodoSourceType, string> = {
  native: 'Workspace tasks',
  widget: 'Widget tickets',
  errors: 'Error-report tasks',
  evolve: 'Evolve tasks',
};

function trustDetail(gap: AutoMergeTrustGap | null, nameOf: AutoMergeStatusViewInput['nameOf']): string {
  switch (gap?.kind) {
    case 'people': {
      const names = gap.userIds.map((id) => nameOf(id) ?? 'someone not in the member directory');
      const verb = gap.userIds.length === 1 ? 'isn’t' : 'aren’t';
      return `${listNames(names)} ${verb} on the “Whose work merges itself” team list in Settings › Jobs › Automation. Add them there, or merge it yourself.`;
    }
    case 'app_user':
      return 'The app user who filed this widget ticket isn’t on the “Whose work merges itself” app users list in Settings › Jobs › Automation. Add them there, or merge it yourself.';
    case 'source':
      return gap.source === 'widget'
        ? 'Only widget tickets filed by a listed app user merge themselves, and no app user filed this one. Merge it yourself.'
        : `${SOURCE_TASKS[gap.source]} never merge themselves. Merge it yourself.`;
    case 'job_untrusted':
      return 'This job runs as untrusted, so its work never merges itself. Merge it yourself.';
    case 'author_not_member':
      return 'Its task wasn’t written by a member, so it never merges itself. Merge it yourself.';
    default:
      return 'Someone who wrote or ran this work isn’t on the “Whose work merges itself” list. Merge it yourself.';
  }
}

/** The audit side of a wait: the coder is (or isn't) fixing findings. */
function auditWait(i: AutoMergeStatusViewInput): AutoMergeStatusView {
  const { audit, prHeadSha, link } = i;
  const atHead = !!audit && (!prHeadSha || !audit.headSha || audit.headSha === prHeadSha);
  if (audit?.status === 'running') {
    return {
      tone: 'waiting', label: 'Auditing',
      headline: 'Merges itself if the audit passes.',
      detail: 'The audit is reviewing the latest commit now.',
      actions: ['open_audit'],
    };
  }
  if (audit?.status === 'fixing') {
    return {
      tone: 'waiting', label: 'Fixing audit findings',
      headline: 'Merges itself once a re-audit passes.',
      detail: `The audit found ${issuesPhrase(audit)}. The coder is fixing them; the fix is audited again before it merges.`,
      actions: ['open_audit'],
    };
  }
  if (audit?.status === 'error' && atHead) {
    return {
      tone: 'attention', label: 'Audit errored',
      headline: 'Won’t merge until an audit passes.',
      detail: `The audit couldn’t finish${audit.error ? `: ${audit.error}` : ''}. Run it again from the pull request, or merge it yourself.`,
      actions: ['open_audit'],
    };
  }
  if (audit?.status === 'completed' && audit.verdict === 'fail' && atHead && audit.autoFixStopped) {
    const stop = audit.autoFixStopped;
    const rounds = stop.rounds === 1 ? '1 round' : `${stop.rounds} rounds`;
    return {
      tone: 'attention',
      label: stop.reason === 'round_cap' ? `Auto-fix stopped after ${rounds}` : 'Auto-fix stopped',
      headline: 'Needs you: won’t merge until an audit passes.',
      detail: stop.reason === 'round_cap'
        ? `Auto-fix ran ${rounds} and the audit still found ${issuesPhrase(audit)}. Fix them and it merges after the re-audit, or merge it yourself.`
        : `The last fix round pushed nothing, and the audit still found ${issuesPhrase(audit)}. Fix them and it merges after the re-audit, or merge it yourself.`,
      actions: ['open_audit', 'fix_audit'],
    };
  }
  if (audit?.status === 'completed' && audit.verdict === 'fail' && atHead) {
    return link?.autoFixEnabled
      ? {
        tone: 'waiting', label: 'Audit failed',
        headline: 'Merges itself once a re-audit passes.',
        detail: `The audit found ${issuesPhrase(audit)}. Auto-fix starts the coder on them.`,
        actions: ['open_audit'],
      }
      : {
        tone: 'attention', label: 'Audit failed',
        headline: 'Won’t merge until an audit passes.',
        detail: `The audit found ${issuesPhrase(audit)}, and auto-fix is off. Fix them and it merges after the re-audit, or merge it yourself.`,
        actions: ['open_audit', 'fix_audit'],
      };
  }
  if (audit?.status === 'completed' && audit.verdict === 'pass' && !atHead) {
    return {
      tone: 'waiting', label: 'Waiting for re-audit',
      headline: 'Merges itself once the latest commit passes its audit.',
      detail: 'The last audit passed at an older commit. The latest commit is audited before it merges.',
      actions: ['open_audit'],
    };
  }
  return {
    tone: 'waiting', label: 'Waiting for audit',
    headline: 'Merges itself once the audit passes.',
    detail: 'No audit has finished on the latest commit yet.',
    actions: ['open_audit'],
  };
}

export function autoMergeStatusView(i: AutoMergeStatusViewInput): AutoMergeStatusView | null {
  const { status } = i;
  if (!status || HOLDS_NOTHING.has(status.decision)) return null;
  switch (status.decision) {
    case 'audit_pending':
      return auditWait(i);
    case 'job_busy':
      // A fix round after a failed audit reads as the audit wait it is.
      if (i.audit?.status === 'fixing') return auditWait(i);
      return {
        tone: 'waiting', label: 'Job working',
        headline: 'Auto-merge checks again when the job finishes.',
        detail: 'The job is working on this branch again.',
        actions: [],
      };
    case 'task_not_done':
      return {
        tone: 'attention', label: 'Merges when task is done',
        headline: 'Merges itself once its task is marked done.',
        detail: 'The job finished, but its task isn’t marked done.',
        actions: ['mark_task_done'],
      };
    case 'not_trusted':
      return {
        tone: 'attention', label: 'Manual merge',
        headline: 'Won’t merge itself.',
        detail: trustDetail(status.trustGap, i.nameOf),
        actions: status.trustGap?.kind === 'people' || status.trustGap?.kind === 'app_user' ? ['open_settings'] : [],
      };
    case 'draft':
      return {
        tone: 'attention', label: 'Merges when out of draft',
        headline: 'Merges itself once the pull request is out of draft.',
        detail: 'The pull request is still a draft. Mark it ready for review from the Merge button.',
        actions: [],
      };
    case 'foreign_head':
      return {
        tone: 'attention', label: 'Manual merge',
        headline: 'Won’t merge itself.',
        detail: 'The pull request comes from a fork, not this project’s repository. Merge it yourself.',
        actions: [],
      };
    case 'private_job':
      return {
        tone: 'attention', label: 'Manual merge',
        headline: 'Won’t merge itself.',
        detail: 'A private browser job’s pull request is merged only by its member.',
        actions: [],
      };
    case 'conflicts':
      return i.link?.autoResolveConflictsEnabled
        ? {
          tone: 'waiting', label: 'Resolving conflicts',
          headline: 'Merges itself once the conflicts are resolved.',
          detail: 'The branch conflicts with its base. Auto-resolve starts the coder on a rebase.',
          actions: [],
        }
        : {
          tone: 'attention', label: 'Held by conflicts',
          headline: 'Merges itself once the conflicts are resolved.',
          detail: 'The branch conflicts with its base, and auto-resolve is off.',
          actions: ['resolve_conflicts'],
        };
    case 'in_flight':
      return {
        tone: 'merging', label: 'Merging',
        headline: 'Merging now.',
        detail: 'Everything auto-merge waits for is in place; GitHub is merging the pull request.',
        actions: [],
      };
    case 'refused': {
      const r = status.refusal;
      const reason = sentence(r?.reason || 'GitHub gave no reason');
      return r?.retryAt != null
        ? {
          tone: 'waiting', label: 'GitHub refused · retrying',
          headline: `Tries again ${i.relative(r.retryAt)}.`,
          detail: `GitHub refused the merge (attempt ${r.attempt} of ${r.maxAttempts}): ${reason}`,
          actions: ['retry', 'open_on_github'],
        }
        : {
          tone: 'attention', label: 'GitHub refused',
          headline: 'Auto-merge stopped trying.',
          detail: `GitHub refused the merge ${r?.attempt ?? 'several'} times: ${reason} Fix that on GitHub, then try again or merge it yourself.`,
          actions: ['retry', 'open_on_github'],
        };
    }
    default:
      return null;
  }
}
