import { describe, it, expect } from 'vitest';
import type { Job, JobStatus, Todo, TodoStatus } from '@runhq/server-protocol';
import {
  countProjectToolCounts, selectJobsWaitingToMerge, NO_MERGE_VERDICTS,
  type CountedJob, type CountedTodo,
} from './toolCounts';

/** A job on its own worktree branch unless a test says otherwise. */
const job = (projectId: string, status: JobStatus, over: Partial<CountedJob> = {}): CountedJob =>
  ({ projectId, status, todoId: null, archivedAt: null, gitBranch: 'ticket-1', ...over } as Pick<
    Job, 'projectId' | 'status' | 'todoId' | 'archivedAt' | 'gitBranch'
  >);

const jobs = (...rows: CountedJob[]): ReadonlyMap<string, CountedJob> =>
  new Map(rows.map((row, i) => [`j${i}`, row]));

/** A ticket awaiting a merge decision: `done`/`reviewed` WITH a branch. */
const todo = (status: TodoStatus, over: Partial<CountedTodo> = {}): CountedTodo =>
  ({ status, isArchived: false, gitBranch: 'ticket-1', ...over } as Pick<
    Todo, 'status' | 'isArchived' | 'gitBranch'
  >);

const NO_TODOS: ReadonlyMap<string, CountedTodo> = new Map();
/** No branch has settled its merge question — the ticket-only answer. */
const NONE_SETTLED = NO_MERGE_VERDICTS;

describe('countProjectToolCounts — active', () => {
  it('counts the jobs an agent is executing right now, per project', () => {
    const out = countProjectToolCounts(['a', 'b'], {
      jobs: jobs(job('a', 'working'), job('a', 'running'), job('b', 'working')),
      todos: NO_TODOS,
      mergeSettled: NONE_SETTLED,
    });
    expect(out.get('a')).toEqual({ jobs: { active: 2, waiting: 0 } });
    expect(out.get('b')).toEqual({ jobs: { active: 1, waiting: 0 } });
  });

  it('does not count a job that is standing still — idle, queued or blocked on a person', () => {
    const out = countProjectToolCounts(['a'], {
      jobs: jobs(
        job('a', 'idle'), job('a', 'queued'), job('a', 'needs_help'),
        job('a', 'closing'), job('a', 'completed'),
      ),
      todos: NO_TODOS,
      mergeSettled: NONE_SETTLED,
    });
    // `needs_help` in particular: it was the old red pill's whole reason for
    // being, and "(1 working)" for a job waiting on the user would be a lie.
    expect(out.get('a')).toEqual({});
  });
});

describe('countProjectToolCounts — waiting to be merged', () => {
  const merged = (): ToolCountFixtures => ({
    jobs: jobs(
      job('a', 'completed', { todoId: 't1' }),
      job('a', 'idle', { todoId: 't2' }),
      job('a', 'working', { todoId: 't3' }),
    ),
    todos: new Map<string, CountedTodo>([
      ['t1', todo('done')],       // PR up, awaiting review
      ['t2', todo('reviewed')],   // approved, awaiting merge
      ['t3', todo('in_progress')],
    ]),
    mergeSettled: NONE_SETTLED,
  });
  type ToolCountFixtures = Parameters<typeof countProjectToolCounts>[1];

  it('counts a job whose task is finished and waiting on a merge decision', () => {
    // The job's own status is beside the point: a completed job whose ticket
    // still wants merging is exactly what the pill is for.
    expect(countProjectToolCounts(['a'], merged()).get('a')).toEqual({ jobs: { active: 1, waiting: 2 } });
  });

  it('does not count a task that is still being worked on, or one with no branch to merge', () => {
    const out = countProjectToolCounts(['a'], {
      jobs: jobs(job('a', 'completed', { todoId: 't1' }), job('a', 'completed', { todoId: 't2' })),
      todos: new Map<string, CountedTodo>([
        ['t1', todo('in_progress')],
        // Finished, but committed straight to base: nothing to merge, so no
        // action would ever clear a number here.
        ['t2', todo('done', { gitBranch: null })],
      ]),
      mergeSettled: NONE_SETTLED,
    });
    expect(out.get('a')).toEqual({});
  });

  it('does not count a job that ran without a worktree, whatever its ticket says', () => {
    // Regression: dozens of jobs counted as waiting to be merged on a project
    // whose jobs run in the shared checkout. Every merge control a job offers acts on the JOB's
    // branch, so a job with none has nothing the Jobs UI could ever merge —
    // even when its ticket still carries a branch from an earlier run, or from
    // a worktree since removed.
    const out = countProjectToolCounts(['a'], {
      jobs: jobs(
        job('a', 'completed', { todoId: 't1', gitBranch: null }),
        job('a', 'completed', { todoId: 't2', gitBranch: undefined }),
      ),
      todos: new Map<string, CountedTodo>([['t1', todo('done')], ['t2', todo('reviewed')]]),
      mergeSettled: NONE_SETTLED,
    });
    expect(out.get('a')).toEqual({});
  });

  it('does not count a job whose branch has already settled the merge question', () => {
    // Regression: a job whose PR was closed still showed under "waiting to be
    // merged". A closed pull request leaves its task at `done` for good — the
    // BE never rewinds it — so the ticket half of the question says "waiting"
    // forever and no action a person could take would ever clear the number.
    // The branch's own verdict is the half that can answer it.
    const settled = countProjectToolCounts(['a'], { ...merged(), mergeSettled: new Set(['j0']) });
    expect(settled.get('a')).toEqual({ jobs: { active: 1, waiting: 1 } });
  });

  it('counts a job whose branch is unknown to the app', () => {
    // An empty set means "nothing settled", never "nothing known": a branch the
    // PR cache has not read yet must leave its job on the board rather than
    // quietly take work off it.
    expect(countProjectToolCounts(['a'], merged()).get('a')).toEqual({ jobs: { active: 1, waiting: 2 } });
  });

  it('does not count an archived task, nor a job with no task at all', () => {
    const out = countProjectToolCounts(['a'], {
      jobs: jobs(job('a', 'completed', { todoId: 't1' }), job('a', 'completed')),
      todos: new Map<string, CountedTodo>([['t1', todo('done', { isArchived: true })]]),
      mergeSettled: NONE_SETTLED,
    });
    expect(out.get('a')).toEqual({});
  });

  it('ignores an archived job — the Jobs tab does not list it, so nothing counts it', () => {
    const out = countProjectToolCounts(['a'], {
      jobs: jobs(
        job('a', 'working', { archivedAt: 1 }),
        job('a', 'completed', { todoId: 't1', archivedAt: 1 }),
      ),
      todos: new Map<string, CountedTodo>([['t1', todo('done')]]),
      mergeSettled: NONE_SETTLED,
    });
    expect(out.get('a')).toEqual({});
  });
});

describe('countProjectToolCounts — shape', () => {
  it('gives every asked-for project an entry and no other project one', () => {
    const out = countProjectToolCounts(['a', 'quiet'], {
      jobs: jobs(job('a', 'working'), job('elsewhere', 'working')),
      todos: NO_TODOS,
      mergeSettled: NONE_SETTLED,
    });
    expect([...out.keys()]).toEqual(['a', 'quiet']);
    expect(out.get('quiet')).toEqual({});
  });

  it('carries numbers for Jobs and for nothing else — no todo, deploy or users count survives', () => {
    const out = countProjectToolCounts(['a'], { jobs: jobs(job('a', 'working')), todos: NO_TODOS, mergeSettled: NONE_SETTLED });
    expect(Object.keys(out.get('a')!)).toEqual(['jobs']);
  });
});

describe('selectJobsWaitingToMerge', () => {
  const sources = () => ({
    jobs: new Map<string, CountedJob>([
      ['j-done', job('a', 'completed', { todoId: 't1' })],
      ['j-working', job('a', 'working', { todoId: 't2' })],
      ['j-reviewed', job('a', 'idle', { todoId: 't3' })],
      ['j-archived', job('a', 'completed', { todoId: 't4', archivedAt: 1 })],
      ['j-other-project', job('b', 'completed', { todoId: 't5' })],
    ]),
    todos: new Map<string, CountedTodo>([
      ['t1', todo('done')],
      ['t2', todo('in_progress')],
      ['t3', todo('reviewed')],
      ['t4', todo('done')],
      ['t5', todo('done')],
    ]),
    mergeSettled: NONE_SETTLED,
  });

  it('names exactly the jobs the pill counts', () => {
    // The whole point of the pair: "2" and "which 2" are one answer, so the
    // list can never be asked to show a job the count did not make.
    const waiting = selectJobsWaitingToMerge('a', sources());
    expect([...waiting].sort()).toEqual(['j-done', 'j-reviewed']);
    expect(waiting.size).toBe(countProjectToolCounts(['a'], sources()).get('a')!.jobs!.waiting);
  });

  it('leaves out the jobs whose merge question is settled — the same set the pill counts', () => {
    const settled = { ...sources(), mergeSettled: new Set(['j-done']) };
    const waiting = selectJobsWaitingToMerge('a', settled);
    expect([...waiting]).toEqual(['j-reviewed']);
    expect(waiting.size).toBe(countProjectToolCounts(['a'], settled).get('a')!.jobs!.waiting);
  });

  it('is scoped to one project', () => {
    expect([...selectJobsWaitingToMerge('b', sources())]).toEqual(['j-other-project']);
    expect([...selectJobsWaitingToMerge('nobody', sources())]).toEqual([]);
  });
});
