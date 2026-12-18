/**
 * The reported scenario, end to end, with nothing faked but the cloud API.
 *
 * A ticket's PR merged and the ticket reads `Merged`. Someone resumes that
 * job's session with a new instruction and the agent starts rewriting code —
 * and the header keeps saying `Merged`, because until now nothing between
 * "the agent is typing" and "a pull request appeared" moved the ticket.
 *
 * Everything below the canonical task API is REAL: a real git repository with
 * a real bare origin and a real merged branch, the real
 * `WorktreeManager.getResumedRoundWork` measurement, and the real SQLite
 * `JobService` holding the reopen marker across calls. Only the BE write is
 * captured, since that is the boundary this workspace does not own.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TodoStatus } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { WorktreeManager } from './WorktreeManager.js';
import { syncTicketToResumedRound, type ResumeTicket, type ResumeTrigger } from './resumedRoundTicketSync.js';

const execFileAsync = promisify(execFile);

describe('a merged job resumed with a new task (real git + real job store)', () => {
  let root: string;
  let origin: string;
  let repo: string;
  let dbPath: string;
  let jobService: JobService;
  let jobId: string;
  let ticket: ResumeTicket;
  let activity: Array<{ from: string; to: string }>;
  const worktreeManager = new WorktreeManager();

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const write = (rel: string, body: string) =>
    fs.promises.mkdir(path.dirname(path.join(repo, rel)), { recursive: true })
      .then(() => fs.promises.writeFile(path.join(repo, rel), body));
  const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n';

  /** Drive the real policy over the real worktree and job row. */
  const sync = (trigger: ResumeTrigger = 'working') =>
    syncTicketToResumedRound(trigger, {
      getTicket: async () => ticket,
      getMarker: () => jobService.getReopenedFrom(jobId),
      getRoundWork: () => worktreeManager.getResumedRoundWork(repo),
      setStatus: async (_taskId, status) => { ticket = { ...ticket, status }; },
      recordStatusChange: async (_taskId, from, to) => { activity.push({ from, to }); },
      setMarker: async (marker) => { jobService.setReopenedFrom(jobId, marker); },
      onChanged: async () => {},
    });

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'resumed-round-e2e-'));
    origin = path.join(root, 'origin.git');
    repo = path.join(root, 'ticket-e0000028');

    await git(root, 'init', '-q', '--bare', '-b', 'master', origin);
    await git(root, 'clone', '-q', origin, repo);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await write('README.md', '# base\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base');
    await git(repo, 'push', '-q', 'origin', 'master');

    // Round one: the ticket's work, pushed, then merged into master by the PR.
    await git(repo, 'checkout', '-q', '-b', 'ticket-e0000028');
    await write('src/feature.ts', lines(12, 'shipped'));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');
    await git(repo, 'push', '-q', '-u', 'origin', 'ticket-e0000028');
    const integrator = path.join(root, 'integrator');
    await git(root, 'clone', '-q', origin, integrator);
    await git(integrator, 'config', 'user.email', 'test@example.com');
    await git(integrator, 'config', 'user.name', 'Test');
    await git(integrator, 'merge', '-q', '--no-ff', '-m', 'Merge PR', 'origin/ticket-e0000028');
    await git(integrator, 'push', '-q', 'origin', 'master');
    await git(repo, 'fetch', '-q', 'origin');

    dbPath = path.join(root, 'workspace.db');
    initDb({ path: dbPath });
    jobService = new JobService(getDb());
    const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'add newbie friendly tutorial mode' }, 'ws_1');
    jobService.setGitBranch(job.id, 'ticket-e0000028', repo);
    jobId = job.id;
    ticket = { id: 'todo_1', status: 'merged' as TodoStatus, canonicalTaskId: 'task_1' };
    activity = [];
  });

  afterEach(async () => {
    closeDb();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('holds at Merged while the resumed session has produced nothing yet', async () => {
    expect(await sync()).toBe('none');
    expect(ticket.status).toBe('merged');
  });

  it('holds at Merged for a change too small to be a round of work', async () => {
    await write('src/feature.ts', lines(12, 'shipped').replace('shipped 3', 'shipped 3 // typo fix'));

    expect(await sync()).toBe('none');
    expect(ticket.status).toBe('merged');
    expect(jobService.getReopenedFrom(jobId)).toBeNull();
  });

  it('falls back to In Progress once the round is really rewriting code', async () => {
    await write('src/feature.ts', lines(12, 'shipped') + lines(40, 'round two'));

    expect(await sync()).toBe('reopened');
    expect(ticket.status).toBe('in_progress');
    expect(jobService.getReopenedFrom(jobId)).toMatchObject({ status: 'merged', branch: 'ticket-e0000028' });
  });

  it('stays In Progress across later checks while the round is still live', async () => {
    await write('src/feature.ts', lines(12, 'shipped') + lines(40, 'round two'));
    await sync();
    await write('src/another.ts', lines(5, 'more'));

    expect(await sync()).toBe('none');
    expect(await sync('completed')).toBe('none');
    expect(ticket.status).toBe('in_progress');
  });

  // The regression in miniature: the agent edited files that were later
  // thrown away, and the ticket read "In Progress" from then on with no way
  // back — even though its code was already deployed.
  it('restores Merged when the round is thrown away', async () => {
    await write('src/feature.ts', lines(12, 'shipped') + lines(40, 'round two'));
    expect(await sync()).toBe('reopened');

    await git(repo, 'checkout', '-q', '--', '.');

    expect(await sync('completed')).toBe('restored');
    expect(ticket.status).toBe('merged');
    expect(jobService.getReopenedFrom(jobId)).toBeNull();
    // Both halves of the round are on the ticket's own log, so the shipping
    // fact survives even if this job row does not.
    expect(activity).toEqual([
      { from: 'merged', to: 'in_progress' },
      { from: 'in_progress', to: 'merged' },
    ]);
  });

  it('restores the env-scoped deployed status exactly as it was', async () => {
    ticket = { ...ticket, status: 'deployed:denv_9afc8fcfda8d4651' as TodoStatus };
    await write('src/feature.ts', lines(12, 'shipped') + lines(40, 'round two'));
    expect(await sync()).toBe('reopened');
    expect(ticket.status).toBe('in_progress');

    await git(repo, 'checkout', '-q', '--', '.');

    expect(await sync('completed')).toBe('restored');
    expect(ticket.status).toBe('deployed:denv_9afc8fcfda8d4651');
  });

  it('does not restore once the round has been pushed — the PR lifecycle owns it', async () => {
    await write('src/feature.ts', lines(12, 'shipped') + lines(40, 'round two'));
    expect(await sync()).toBe('reopened');

    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'round two');
    await git(repo, 'push', '-q', 'origin', 'HEAD');

    // Clean tree, nothing ahead of the remote — and yet the work is real and a
    // follow-up PR is about to claim the ticket.
    expect(await sync('completed')).toBe('none');
    expect(ticket.status).toBe('in_progress');

    // When that PR does land, the BE moves the ticket and the marker retires.
    ticket = { ...ticket, status: 'merged' as TodoStatus };
    expect(await sync('completed')).toBe('forgot');
    expect(jobService.getReopenedFrom(jobId)).toBeNull();
    expect(ticket.status).toBe('merged');
  });

  it('is not fooled by the harness rewriting its own lock file', async () => {
    await write('.claude/scheduled_tasks.lock', `pid=${process.pid}\nsession=abc\nat=${Date.now()}\n`);

    expect(await sync()).toBe('none');
    expect(ticket.status).toBe('merged');
  });
});
