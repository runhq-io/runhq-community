import { describe, it, expect, vi } from 'vitest';
import { launchBuild, type LaunchBuildDeps } from './launchBuild';
import { buildTaskBrief } from './buildBrief';

function deps(overrides: Partial<LaunchBuildDeps> = {}): LaunchBuildDeps {
  return {
    createProject: vi.fn().mockResolvedValue('p1'),
    createTask: vi.fn().mockResolvedValue('t1'),
    deleteTask: vi.fn().mockResolvedValue(undefined),
    createJob: vi.fn().mockResolvedValue('j1'),
    deleteProject: vi.fn().mockResolvedValue(undefined),
    jobExistsForProject: vi.fn().mockResolvedValue(false),
    takenFolderSlugs: () => [],
    stillOnSameWorkspace: () => true,
    ...overrides,
  };
}

const REQUEST = {
  prompt: 'a habit tracker with streaks',
  projectName: 'Habit Tracker',
  coder: 'claude-code' as const,
};

describe('launchBuild', () => {
  it('creates the project, files the prompt as a task on it, then starts the job on that task', async () => {
    const d = deps();
    const result = await launchBuild(d, REQUEST);

    expect(d.createProject).toHaveBeenCalledWith({ name: 'Habit Tracker', folderName: 'habit-tracker' });
    expect(d.createTask).toHaveBeenCalledWith({
      projectId: 'p1',
      title: 'a habit tracker with streaks',
      description: buildTaskBrief('a habit tracker with streaks', 'Habit Tracker'),
    });
    expect(d.createJob).toHaveBeenCalledWith({
      projectId: 'p1',
      todoId: 't1',
      agentConfig: { name: 'Claude Coder', character: 'bot', template: 'claude-code' },
    });
    expect(result).toEqual({ projectId: 'p1', taskId: 't1', jobId: 'j1', folderName: 'habit-tracker' });
    expect(d.deleteProject).not.toHaveBeenCalled();
    expect(d.deleteTask).not.toHaveBeenCalled();
  });

  it('quotes the prompt verbatim (only trimmed) in the brief, and titles the task with its first line', async () => {
    const d = deps();
    await launchBuild(d, { ...REQUEST, prompt: '  Build a CRM. Use Postgres.\nNo auth.  ' });
    const task = vi.mocked(d.createTask).mock.calls[0][0];
    expect(task.title).toBe('Build a CRM. Use Postgres.');
    expect(task.description).toContain('> Build a CRM. Use Postgres.\n> No auth.');
  });

  it('rolls the project back when the task cannot be filed, without attempting a job', async () => {
    const d = deps({ createTask: vi.fn().mockResolvedValue(null) });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to create the task');
    expect(d.createJob).not.toHaveBeenCalled();
    expect(d.deleteTask).not.toHaveBeenCalled();
    expect(d.deleteProject).toHaveBeenCalledWith('p1', 'Habit Tracker');
  });

  it('routes the job to whichever coder was picked', async () => {
    const d = deps();
    await launchBuild(d, { ...REQUEST, coder: 'codex' });
    expect(d.createJob).toHaveBeenCalledWith(
      expect.objectContaining({
        agentConfig: { name: 'Codex Coder', character: 'bot', template: 'codex' },
      }),
    );
  });

  it('avoids a folder another project already owns', async () => {
    const d = deps({ takenFolderSlugs: () => ['habit-tracker', 'my-app'] });
    const result = await launchBuild(d, REQUEST);
    expect(d.createProject).toHaveBeenCalledWith({ name: 'Habit Tracker', folderName: 'habit-tracker-2' });
    expect(result.folderName).toBe('habit-tracker-2');
  });

  it('refuses an empty prompt without creating anything', async () => {
    const d = deps();
    await expect(launchBuild(d, { ...REQUEST, prompt: '   ' })).rejects.toThrow(/describe what you want/i);
    expect(d.createProject).not.toHaveBeenCalled();
  });

  it('refuses an empty project name without creating anything', async () => {
    const d = deps();
    await expect(launchBuild(d, { ...REQUEST, projectName: '  ' })).rejects.toThrow(/name/i);
    expect(d.createProject).not.toHaveBeenCalled();
  });

  it('throws when project creation fails, without attempting a job', async () => {
    const d = deps({ createProject: vi.fn().mockResolvedValue(null) });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to create the project');
    expect(d.createJob).not.toHaveBeenCalled();
    expect(d.deleteProject).not.toHaveBeenCalled();
  });

  it('rolls the project back when the job throws, and rethrows the original error', async () => {
    const d = deps({ createJob: vi.fn().mockRejectedValue(new Error('agent unavailable')) });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('agent unavailable');
    // The rollback has to echo the project name — the server rejects a delete
    // that doesn't confirm it, which would otherwise strand an empty project.
    expect(d.deleteProject).toHaveBeenCalledWith('p1', 'Habit Tracker');
    expect(d.deleteTask).toHaveBeenCalledWith('t1');
  });

  it('rolls the project back when the job silently returns no id', async () => {
    const d = deps({ createJob: vi.fn().mockResolvedValue(null) });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
    expect(d.deleteProject).toHaveBeenCalledWith('p1', 'Habit Tracker');
  });

  it('surfaces the original job failure even when the rollback itself fails', async () => {
    const d = deps({
      createJob: vi.fn().mockRejectedValue(new Error('agent unavailable')),
      deleteProject: vi.fn().mockRejectedValue(new Error('delete failed too')),
    });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('agent unavailable');
  });

  it('wraps a non-Error job failure', async () => {
    const d = deps({ createJob: vi.fn().mockRejectedValue('nope') });
    await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
  });

  describe('ambiguous job-creation failure', () => {
    // The transport reports "the server refused" and "the response never came
    // back" identically. Only the first means nothing was written, and project
    // deletion does not cascade — so rolling back on the second would strand a
    // RUNNING job pointing at a project that no longer exists.
    it('keeps the project when a job DID land despite the null result', async () => {
      const d = deps({
        createJob: vi.fn().mockResolvedValue(null),
        jobExistsForProject: vi.fn().mockResolvedValue(true),
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
      expect(d.jobExistsForProject).toHaveBeenCalledWith('p1');
      expect(d.deleteProject).not.toHaveBeenCalled();
      // The job that landed is working on this task — it stays too.
      expect(d.deleteTask).not.toHaveBeenCalled();
    });

    it('keeps the project when it cannot find out either way', async () => {
      const d = deps({
        createJob: vi.fn().mockResolvedValue(null),
        jobExistsForProject: vi.fn().mockRejectedValue(new Error('offline')),
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
      expect(d.deleteProject).not.toHaveBeenCalled();
    });

    it('still rolls back when the server definitively wrote nothing', async () => {
      const d = deps({
        createJob: vi.fn().mockResolvedValue(null),
        jobExistsForProject: vi.fn().mockResolvedValue(false),
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
      expect(d.deleteProject).toHaveBeenCalledWith('p1', 'Habit Tracker');
    });

    it('treats an unanswered question as unknown, not as "no jobs"', async () => {
      // The check raises when the request fails, so a sick connection can never
      // masquerade as an empty project and authorise a delete.
      const d = deps({
        createJob: vi.fn().mockResolvedValue(null),
        jobExistsForProject: vi.fn().mockRejectedValue(new Error('Failed to list jobs: 503')),
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
      expect(d.deleteProject).not.toHaveBeenCalled();
    });
  });

  describe('workspace binding', () => {
    // Every transport call is routed by the live connection, so a switch
    // between the two writes would create the job on the NEW workspace while
    // naming a project that only exists on the old one.
    it('aborts without creating the job when the workspace changed mid-launch', async () => {
      const d = deps({ stillOnSameWorkspace: () => false });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow(/workspace changed/i);
      expect(d.createTask).not.toHaveBeenCalled();
      expect(d.createJob).not.toHaveBeenCalled();
    });

    it('aborts without creating the job when the workspace changes while the task is filed', async () => {
      let onSame = true;
      const d = deps({
        createTask: vi.fn().mockImplementation(async () => { onSame = false; return 't1'; }),
        stillOnSameWorkspace: () => onSame,
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow(/workspace changed/i);
      expect(d.createJob).not.toHaveBeenCalled();
      expect(d.deleteTask).not.toHaveBeenCalled();
    });

    it('does not issue a delete down a connection that never saw the project', async () => {
      // `deleteProject` travels the LIVE connection. After a switch that is the
      // new workspace, where this project does not exist — the delete cannot
      // undo anything and has no business being sent there at all.
      const d = deps({ stillOnSameWorkspace: () => false });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow(/workspace changed/i);
      expect(d.deleteProject).not.toHaveBeenCalled();
    });

    it('abandons a rollback if the workspace moves while the job request is in flight', async () => {
      let onSame = true;
      const d = deps({
        createJob: vi.fn().mockImplementation(async () => { onSame = false; return null; }),
        stillOnSameWorkspace: () => onSame,
      });
      await expect(launchBuild(d, REQUEST)).rejects.toThrow('Failed to start the build');
      expect(d.deleteProject).not.toHaveBeenCalled();
    });
  });
});
