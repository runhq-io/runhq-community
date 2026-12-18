/**
 * GitHubTaskPullRequests — the cloud's openPullRequestForReadyTask, ported to
 * Community: driven against a scripted GitHub (`PullRequestOpener` + getRepo)
 * and an in-memory ticket record, then once end to end through LocalTaskStore.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalTask, CanonicalTaskActivityEntry } from '@runhq/server-protocol';
import type { GitHubRepoInfo, PullRequestOpener, RepoRef } from '../../contracts.js';
import {
  GitHubTaskPullRequests,
  INVALID_BRANCH_REASON,
  NO_GITHUB_LINK_REASON,
  NO_PR_TO_MARK_READY_REASON,
  NO_PUSHED_COMMITS_REASON,
  normalizeReadyPrError,
  type ProjectRepoLink,
  type TaskPullRequestLinked,
} from './githubTaskPullRequests.js';
import type { PullRequestOpenRequest, PullRequestTaskAccess } from './pullRequests.js';
import { LocalTaskStore } from './LocalTaskStore.js';
import { LocalNotificationSink } from './LocalNotificationSink.js';

const TASK_ID = 'e0000026-0000-4000-8000-000000000001';
const BRANCH = 'ticket-e0000026';
const REPO: RepoRef = { owner: 'octo', repo: 'app' };

interface FakePr { number: number; url: string; nodeId: string; isDraft: boolean; head: string; base: string; open: boolean }

/** A scripted GitHub: branches that exist, pull requests by head, and every call made. */
class FakeGitHub implements PullRequestOpener {
  branches = new Map<string, string>([[BRANCH, 'sha-1']]);
  prs: FakePr[] = [];
  defaultBranch = 'main';
  calls: string[] = [];
  /** Delay inside the lookup, so two unserialized callers would both see "no PR". */
  lookupDelayMs = 0;
  /** Called before a create; may throw or add a PR behind the caller's back. */
  beforeCreate: (() => void) | null = null;
  private next = 40;

  async getRepo(repo: RepoRef): Promise<GitHubRepoInfo> {
    this.calls.push('getRepo');
    return { name: repo.repo, full_name: `${repo.owner}/${repo.repo}`, owner: repo.owner, clone_url: '', default_branch: this.defaultBranch, private: true };
  }
  async getBranchHead(_repo: RepoRef, branch: string): Promise<string | null> {
    this.calls.push(`getBranchHead ${branch}`);
    return this.branches.get(branch) ?? null;
  }
  async findOpenPullRequestByHead(_repo: RepoRef, head: string) {
    this.calls.push(`find ${head}`);
    if (this.lookupDelayMs) await new Promise((r) => setTimeout(r, this.lookupDelayMs));
    const pr = this.prs.find((p) => p.open && p.head === head);
    return pr ? { number: pr.number, url: pr.url, nodeId: pr.nodeId, isDraft: pr.isDraft } : null;
  }
  async createPullRequest(_repo: RepoRef, args: { title: string; head: string; base: string; body?: string; draft?: boolean }) {
    this.calls.push(`create ${args.head}→${args.base} draft=${!!args.draft}`);
    this.beforeCreate?.();
    if (this.prs.some((p) => p.open && p.head === args.head)) throw new Error('Validation Failed: A pull request already exists for octo:' + args.head);
    const pr = this.add({ head: args.head, base: args.base, isDraft: !!args.draft });
    return { number: pr.number, url: pr.url, headRef: pr.head, nodeId: pr.nodeId, isDraft: pr.isDraft };
  }
  async markPullRequestReady(_repo: RepoRef, prNumber: number): Promise<void> {
    this.calls.push(`ready #${prNumber}`);
    const pr = this.prs.find((p) => p.number === prNumber);
    if (pr) pr.isDraft = false;
  }
  add(p: { head: string; base?: string; isDraft: boolean }): FakePr {
    const number = this.next++;
    const pr = { number, url: `https://github.com/octo/app/pull/${number}`, nodeId: `PR_${number}`, base: 'main', open: true, ...p };
    this.prs.push(pr);
    return pr;
  }
}

/** The ticket's record, held in memory the way LocalTaskStore holds it. */
class FakeTask implements PullRequestTaskAccess {
  activity: CanonicalTaskActivityEntry[] = [];
  task: CanonicalTask;
  statusWrites: string[] = [];
  private seq = 0;
  constructor(over: Partial<CanonicalTask> = {}) {
    this.task = {
      id: TASK_ID, serverId: 'srv', workspaceProjectId: 'proj-a', title: 'Fix the login redirect', status: 'in_progress',
      visibility: 'private', isPublished: false, sourceType: 'manual', createdByType: 'member', commentsDisabled: false,
      type: 'task', upvoteCount: 0, createdAt: '', updatedAt: '', ...over,
    } as CanonicalTask;
  }
  async getTask() { return { ...this.task }; }
  async listActivity() { return this.activity.map((a) => ({ ...a })); }
  async addActivity(taskId: string, body: Record<string, unknown>) {
    const entry = {
      id: `a${++this.seq}`, taskId, type: body.type, content: (body.content as string) ?? null,
      metadata: (body.metadata as Record<string, unknown>) ?? null, createdByType: body.createdByType ?? 'member', createdAt: '',
    } as CanonicalTaskActivityEntry;
    this.activity.push(entry);
    return entry;
  }
  async recordBranchPushed(taskId: string, input: { content: string; metadata: Record<string, unknown> & { branch: string } }) {
    if (this.activity.some((a) => a.type === 'branch_pushed' && a.metadata?.branch === input.metadata.branch)) return false;
    await this.addActivity(taskId, { type: 'branch_pushed', content: input.content, metadata: input.metadata, createdByType: 'system' });
    return true;
  }
  async setStatus(_taskId: string, status: string) {
    this.statusWrites.push(status);
    this.task = { ...this.task, status: status as CanonicalTask['status'] };
    return { ...this.task };
  }
  /** A push recorded as the cloud's webhook (or an earlier recovery) records it. */
  pushed(branch = BRANCH, extra: Record<string, unknown> = {}) {
    this.activity.push({
      id: `a${++this.seq}`, taskId: TASK_ID, type: 'branch_pushed', content: `Branch ${branch} pushed`, createdByType: 'system', createdAt: '',
      metadata: { shortId: 'e0000026', owner: 'octo', repo: 'app', branch, base: 'main', installationId: null, projectId: 'proj-a', title: 'Fix the login redirect', ...extra },
    } as CanonicalTaskActivityEntry);
  }
  linked(number: number, state: 'open' | 'merged' | 'closed', branch = BRANCH) {
    this.activity.push({
      id: `a${++this.seq}`, taskId: TASK_ID, type: 'pr_linked', createdByType: 'system', createdAt: '',
      metadata: { number, url: `https://github.com/octo/app/pull/${number}`, state, repoBranch: branch },
    } as CanonicalTaskActivityEntry);
  }
  links() { return this.activity.filter((a) => a.type === 'pr_linked').map((a) => a.metadata); }
}

let github: FakeGitHub;
let record: FakeTask;
let links: Record<string, ProjectRepoLink | null>;
let jobBranches: Record<string, string | null>;
let announced: TaskPullRequestLinked[];
let opener: GitHubTaskPullRequests;

beforeEach(() => {
  github = new FakeGitHub();
  record = new FakeTask();
  links = { 'proj-a': { repo: REPO, baseBranch: null } };
  jobBranches = { 'job-1': BRANCH };
  announced = [];
  opener = new GitHubTaskPullRequests({
    github,
    repoOf: (id) => links[id] ?? null,
    branchOfJob: (id) => jobBranches[id] ?? null,
    onPullRequestLinked: (e) => { announced.push(e); },
  });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function request(over: Partial<PullRequestOpenRequest> = {}): PullRequestOpenRequest {
  return {
    task: record.task, mode: 'draft', createIfMissing: true, recoverBranch: null,
    readyForReviewAt: null, readyForReviewBranch: null, workspaceJobId: null, tasks: record, ...over,
  };
}
const draft = (over: Partial<PullRequestOpenRequest> = {}) => opener.open(request(over));
const ready = (over: Partial<PullRequestOpenRequest> = {}) => opener.open(request({ mode: 'ready', ...over }));

describe('draft mode (Open/New PR)', () => {
  it('opens a draft PR into the repo default, links it, leaves the status alone and says so', async () => {
    record.pushed();
    expect(await draft()).toEqual({ status: 'opened', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.calls).toContain(`create ${BRANCH}→main draft=true`);
    expect(record.links()).toEqual([{ number: 40, url: 'https://github.com/octo/app/pull/40', state: 'open', repoBranch: BRANCH }]);
    expect(record.statusWrites).toEqual([]);
    expect(announced).toEqual([{ taskId: TASK_ID, projectId: 'proj-a', jobId: null, branch: BRANCH, number: 40, url: 'https://github.com/octo/app/pull/40', state: 'open', isDraft: true }]);
  });

  it('targets the project base override, resolved live (not the base recorded with the push)', async () => {
    record.pushed(BRANCH, { base: 'master' });
    links['proj-a'] = { repo: REPO, baseBranch: 'develop' };
    await draft();
    expect(github.calls).toContain(`create ${BRANCH}→develop draft=true`);
    expect(github.calls).not.toContain('getRepo');
  });

  it('links an open PR GitHub already has, once', async () => {
    record.pushed();
    github.add({ head: BRANCH, isDraft: true });
    expect(await draft()).toEqual({ status: 'linked_existing', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(await draft()).toMatchObject({ status: 'linked_existing' });
    expect(record.links()).toHaveLength(1);
    expect(github.calls.filter((c) => c.startsWith('create'))).toEqual([]);
  });

  it('the ready-for-review stamp (for this branch) opens it ready, not as a draft', async () => {
    record.pushed();
    expect(await draft({ readyForReviewAt: 1, readyForReviewBranch: BRANCH })).toMatchObject({ status: 'opened' });
    expect(github.calls).toContain(`create ${BRANCH}→main draft=false`);
    expect(announced[0].isDraft).toBe(false);
  });

  it('a stamp for a different branch says nothing about this one', async () => {
    record.pushed();
    await draft({ readyForReviewAt: 1, readyForReviewBranch: 'ticket-ffff0000' });
    expect(github.calls).toContain(`create ${BRANCH}→main draft=true`);
  });

  it('the stamp promotes an existing draft, linking it after the promotion', async () => {
    record.pushed();
    github.add({ head: BRANCH, isDraft: true });
    expect(await draft({ readyForReviewAt: 1, readyForReviewBranch: BRANCH })).toMatchObject({ status: 'marked_ready', prNumber: 40 });
    expect(github.prs[0].isDraft).toBe(false);
    expect(record.links()).toHaveLength(1);
  });

  it('after a merged PR, the follow-up opens ready and restarts the ticket round at done', async () => {
    record.pushed();
    record.linked(12, 'merged');
    record.task = { ...record.task, status: 'merged' };
    expect(await draft()).toMatchObject({ status: 'opened', prNumber: 40 });
    expect(github.calls).toContain(`create ${BRANCH}→main draft=false`);
    expect(record.statusWrites).toEqual(['done']);
  });

  it('a ticket already in its open round keeps its status on a follow-up', async () => {
    record.pushed();
    record.linked(12, 'merged');
    record.task = { ...record.task, status: 'reviewed' };
    await draft();
    expect(record.statusWrites).toEqual([]);
  });

  it('skips when a linked PR is open but GitHub no longer lists it', async () => {
    record.pushed();
    record.linked(12, 'open');
    expect(await draft()).toEqual({ status: 'skipped', reason: 'A pull request is already open for this branch.' });
  });
});

describe('ready mode (ready signal / done)', () => {
  it('opens a ready PR when none exists, links it and keeps the ticket done', async () => {
    record.pushed();
    expect(await ready()).toEqual({ status: 'opened', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.calls).toContain(`create ${BRANCH}→main draft=false`);
    expect(record.links()).toHaveLength(1);
    expect(record.statusWrites).toEqual(['done']);
    expect(announced).toMatchObject([{ number: 40, isDraft: false }]);
  });

  it('promotes the existing draft PR', async () => {
    record.pushed();
    github.add({ head: BRANCH, isDraft: true });
    record.linked(40, 'open');
    expect(await ready({ createIfMissing: false })).toEqual({ status: 'marked_ready', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.prs[0].isDraft).toBe(false);
    expect(record.links()).toHaveLength(1);
    expect(record.statusWrites).toEqual(['done']);
  });

  it('promote-existing with no open PR opens nothing', async () => {
    record.pushed();
    expect(await ready({ createIfMissing: false })).toEqual({ status: 'skipped', reason: NO_PR_TO_MARK_READY_REASON });
    expect(github.calls.filter((c) => c.startsWith('create'))).toEqual([]);
    expect(record.statusWrites).toEqual([]);
  });

  it('a PR opened by hand during the create is adopted and promoted, not reported as an error', async () => {
    record.pushed();
    github.beforeCreate = () => { github.beforeCreate = null; github.add({ head: BRANCH, isDraft: true }); };
    expect(await ready()).toEqual({ status: 'marked_ready', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.prs[0].isDraft).toBe(false);
    expect(record.links()).toHaveLength(1);
  });

  it('a create that fails with nothing on the branch is an error outcome carrying GitHub’s words', async () => {
    record.pushed();
    github.beforeCreate = () => { throw new Error('Validation Failed: No commits between main and ticket-e0000026'); };
    expect(await ready()).toEqual({ status: 'error', message: 'Validation Failed: No commits between main and ticket-e0000026' });
    expect(record.statusWrites).toEqual([]);
  });

  it('un-drafts the ticket’s other open draft PRs (multi-branch work)', async () => {
    record.pushed('ticket-e0000026-api', { repo: 'api' });
    record.pushed(); // the latest push is the primary branch
    const other = github.add({ head: 'ticket-e0000026-api', isDraft: true });
    await ready();
    expect(other.isDraft).toBe(false);
    expect(record.links().map((l) => l?.repoBranch)).toEqual([BRANCH, 'ticket-e0000026-api']);
  });
});

describe('refusals and recovery', () => {
  it('no GitHub link → skipped', async () => {
    record.pushed();
    links = {};
    expect(await draft()).toEqual({ status: 'skipped', reason: NO_GITHUB_LINK_REASON });
  });

  it('no push recorded and nothing to recover → skipped', async () => {
    expect(await draft()).toEqual({ status: 'skipped', reason: NO_PUSHED_COMMITS_REASON });
  });

  it('records the bound job’s branch from GitHub (same shape as the cloud webhook), then opens', async () => {
    expect(await draft({ workspaceJobId: 'job-1' })).toMatchObject({ status: 'opened', prNumber: 40 });
    const pushes = record.activity.filter((a) => a.type === 'branch_pushed');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      content: `Branch ${BRANCH} pushed`,
      createdByType: 'system',
      metadata: { shortId: 'e0000026', owner: 'octo', repo: 'app', branch: BRANCH, base: 'main', installationId: null, projectId: 'proj-a', title: 'Fix the login redirect' },
    });
    expect(github.calls.indexOf(`getBranchHead ${BRANCH}`)).toBeLessThan(github.calls.indexOf(`create ${BRANCH}→main draft=true`));
  });

  it('the ready signal’s branch wins over the job’s', async () => {
    github.branches.set('ticket-e0000026-v2', 'sha-2');
    await ready({ recoverBranch: 'ticket-e0000026-v2', workspaceJobId: 'job-1' });
    expect(github.calls).toContain('create ticket-e0000026-v2→main draft=false');
  });

  it('a job branch GitHub does not have is not recorded', async () => {
    github.branches.clear();
    expect(await draft({ workspaceJobId: 'job-1' })).toEqual({ status: 'skipped', reason: NO_PUSHED_COMMITS_REASON });
    expect(record.activity).toEqual([]);
  });

  it('a job working on the base branch itself records nothing and opens nothing', async () => {
    jobBranches['job-1'] = 'main';
    github.branches.set('main', 'sha-main');
    expect(await draft({ workspaceJobId: 'job-1' })).toEqual({ status: 'skipped', reason: NO_PUSHED_COMMITS_REASON });
    expect(record.activity).toEqual([]);
  });

  it('a recorded branch that is now the project’s base → skipped', async () => {
    record.pushed();
    links['proj-a'] = { repo: REPO, baseBranch: BRANCH };
    expect(await draft()).toEqual({ status: 'skipped', reason: INVALID_BRANCH_REASON });
  });

  it('a GitHub failure while looking for the branch is an error outcome, never a throw', async () => {
    github.getBranchHead = async () => { throw new Error('<!DOCTYPE html><html>Unicorn</html>'); };
    expect(await draft({ workspaceJobId: 'job-1' })).toEqual({ status: 'error', message: normalizeReadyPrError('<html>') });
  });
});

describe('one head, one pull request', () => {
  it('concurrent requests for one branch open ONE PR; the others link or promote it', async () => {
    record.pushed();
    github.lookupDelayMs = 15;
    const results = await Promise.all([draft(), ready(), draft()]);
    expect(github.prs).toHaveLength(1);
    expect(github.calls.filter((c) => c.startsWith('create'))).toHaveLength(1);
    expect(results.map((r) => r.status)).toEqual(['opened', 'marked_ready', 'linked_existing']);
    expect(github.prs[0].isDraft).toBe(false);
    expect(record.links()).toHaveLength(1);
  });
});

describe('through LocalTaskStore', () => {
  let sqlite: Database.Database;
  afterEach(() => sqlite.close());

  it('requestPullRequest records the job’s pushed branch and opens its draft PR', async () => {
    sqlite = new Database(':memory:');
    const server = { serverId: 'srv-1', serverName: () => 'Studio' };
    const members = { isMember: (id: string) => id === 'user-ada', memberIds: () => ['user-ada'] };
    const sink = new LocalNotificationSink({ sqlite, server, members, now: () => 1, projectName: () => 'Website' });
    const store = new LocalTaskStore({ sqlite, server, members, notifications: sink });
    const task = await store.createTask({
      workspaceProjectId: 'proj-a', workspaceChannelId: 'chan-a', title: 'Fix the login redirect',
      createdByType: 'member', createdById: 'user-ada', createdByName: 'Ada',
    });
    const branch = `ticket-${task.id.slice(0, 8)}`;
    github.branches.set(branch, 'sha-9');
    jobBranches['job-7'] = branch;
    store.setJobResolver((id) => (id === task.id ? 'job-7' : null));
    store.setTaskPullRequests(opener);

    expect(await store.requestPullRequest(task.id)).toEqual({ status: 'opened', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.calls).toContain(`create ${branch}→main draft=true`);
    const activity = await store.listActivity(task.id);
    expect(activity.map((a) => a.type)).toEqual(['branch_pushed', 'pr_linked']);
    expect(activity[0].metadata).toMatchObject({ branch, projectId: 'proj-a', shortId: task.id.slice(0, 8) });
    expect(activity[1].metadata).toEqual({ number: 40, url: 'https://github.com/octo/app/pull/40', state: 'open', repoBranch: branch });
    expect(announced).toMatchObject([{ taskId: task.id, jobId: 'job-7', branch, isDraft: true }]);

    // The coder's ready signal promotes it and keeps the ticket done.
    let result: unknown;
    await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: branch }, { onPrResult: (r) => { result = r; } });
    expect(result).toEqual({ status: 'marked_ready', prNumber: 40, url: 'https://github.com/octo/app/pull/40' });
    expect(github.prs[0].isDraft).toBe(false);
    expect((await store.getTask(task.id))?.status).toBe('done');
    expect((await store.listActivity(task.id)).filter((a) => a.type === 'pr_linked')).toHaveLength(1);
  });
});
