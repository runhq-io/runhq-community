import { describe, it, expect, vi } from 'vitest';
import { resolveChatEntity, type ChatEntityLookups } from './chatEntityLinks';

const JOB = 'job_ExampleJob000006';

function lookups(over: Partial<ChatEntityLookups> = {}): ChatEntityLookups {
  return {
    surface: (t) => ({ path: `/path/${t.kind}`, apply: vi.fn() }),
    projectPath: (id) => `/server/s1/project/${id}`,
    findJob: () => null,
    findTask: () => null,
    findProject: () => null,
    selectProject: vi.fn(),
    repo: () => null,
    ...over,
  };
}

describe('resolveChatEntity', () => {
  it('opens a known job through the shared navigation', () => {
    const apply = vi.fn();
    const surface = vi.fn(() => ({ path: '/server/s1/project/p1/jobs/job_x', apply }));
    const dest = resolveChatEntity(
      { kind: 'job', value: JOB },
      lookups({ findJob: () => ({ projectId: 'p1', name: 'fix login' }), surface }),
    );
    expect(surface).toHaveBeenCalledWith({ kind: 'job', projectId: 'p1', jobId: JOB });
    expect(dest).toMatchObject({ href: '/server/s1/project/p1/jobs/job_x', external: false, title: 'Open job “fix login”' });
    dest?.apply?.();
    expect(apply).toHaveBeenCalled();
  });

  it('leaves an unknown job unlinked', () => {
    expect(resolveChatEntity({ kind: 'job', value: JOB }, lookups())).toBeNull();
  });

  it('leaves a job unlinked when its surface does not resolve', () => {
    const dest = resolveChatEntity(
      { kind: 'job', value: JOB },
      lookups({ findJob: () => ({ projectId: 'gone', name: 'x' }), surface: () => null }),
    );
    expect(dest).toBeNull();
  });

  it('opens a known task and names it', () => {
    const surface = vi.fn(() => ({ path: '/todo?todo=todo_1', apply: vi.fn() }));
    const dest = resolveChatEntity(
      { kind: 'task', value: 'todo_1' },
      lookups({ findTask: () => ({ id: 'todo_1', projectId: 'p1', title: 'Make things clickable' }), surface }),
    );
    expect(surface).toHaveBeenCalledWith({ kind: 'task', projectId: 'p1', taskId: 'todo_1' });
    expect(dest).toMatchObject({ href: '/todo?todo=todo_1', title: 'Open ticket “Make things clickable”' });
  });

  it('leaves a task whose project is unknown unlinked', () => {
    const dest = resolveChatEntity(
      { kind: 'task', value: 'todo_1' },
      lookups({ findTask: () => ({ id: 'todo_1', projectId: null }) }),
    );
    expect(dest).toBeNull();
  });

  describe('short ticket ids', () => {
    it('links a bare hex id only when a task answers to it', () => {
      expect(resolveChatEntity({ kind: 'taskShort', value: 'e0100022' }, lookups())).toBeNull();
      const dest = resolveChatEntity(
        { kind: 'taskShort', value: 'e0100022' },
        lookups({ findTask: () => ({ id: 'todo_1', projectId: 'p1', title: 'T' }) }),
      );
      expect(dest).toMatchObject({ href: '/path/task' });
    });

    it('falls back to the share-link route for a `ticket-` slug this workspace has not hydrated', () => {
      expect(resolveChatEntity({ kind: 'taskBranch', value: 'e0100022' }, lookups())).toEqual({
        href: '/task/e0100022',
        external: false,
        title: 'Open ticket e0100022',
      });
    });

    it('prefers the local task over the share-link route for a `ticket-` slug', () => {
      const dest = resolveChatEntity(
        { kind: 'taskBranch', value: 'e0100022' },
        lookups({ findTask: () => ({ id: 'todo_1', projectId: 'p1', title: 'T' }) }),
      );
      expect(dest).toMatchObject({ href: '/path/task', title: 'Open ticket “T”' });
    });
  });

  it('opens a known project at its tab-less entry URL', () => {
    const selectProject = vi.fn();
    const dest = resolveChatEntity(
      { kind: 'project', value: 'proj_1' },
      lookups({ findProject: () => ({ name: 'RunHQ Cloud + BE' }), selectProject }),
    );
    expect(dest).toMatchObject({ href: '/server/s1/project/proj_1', title: 'Open project “RunHQ Cloud + BE”' });
    dest?.apply?.();
    expect(selectProject).toHaveBeenCalledWith('proj_1');
  });

  it('leaves an unknown project unlinked', () => {
    expect(resolveChatEntity({ kind: 'project', value: 'proj_1' }, lookups())).toBeNull();
  });

  describe('pull requests', () => {
    it('points at the repo of the project being read in', () => {
      const dest = resolveChatEntity(
        { kind: 'pullRequest', value: '666' },
        lookups({ repo: () => ({ owner: 'runhq-io', name: 'runhq' }) }),
      );
      expect(dest).toEqual({
        href: 'https://github.com/runhq-io/runhq/pull/666',
        external: true,
        title: 'Open pull request #666 on GitHub',
      });
    });

    it('stays plain text when there is no repo to resolve it against', () => {
      expect(resolveChatEntity({ kind: 'pullRequest', value: '666' }, lookups())).toBeNull();
    });
  });

  it('shortens a long name in the tooltip', () => {
    const name = 'x'.repeat(200);
    const dest = resolveChatEntity({ kind: 'job', value: JOB }, lookups({ findJob: () => ({ projectId: 'p1', name }) }));
    expect(dest!.title.length).toBeLessThan(80);
    expect(dest!.title).toContain('…');
  });
});
