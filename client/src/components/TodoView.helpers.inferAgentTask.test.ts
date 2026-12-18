/**
 * inferAgentTask maps a task's title/description to the agent task type and the
 * default command used when a task is created-and-assigned. It is shared by the
 * inline TodoView create flow and the page-level CreateTodoModal, so both
 * entry points pick the same agent + command for identical text.
 */
import { describe, it, expect } from 'vitest';
import { inferAgentTask } from './TodoView.helpers';

describe('inferAgentTask', () => {
  it('classifies review-style tasks', () => {
    expect(inferAgentTask('Review the PR')).toEqual({
      taskType: 'review',
      command: 'Review and see if the issue has been resolved',
    });
    expect(inferAgentTask(undefined, 'check if the deploy is green')).toMatchObject({
      taskType: 'review',
    });
    expect(inferAgentTask('please verify the migration')).toMatchObject({ taskType: 'review' });
  });

  it('classifies bug/repro-style tasks', () => {
    expect(inferAgentTask('Fix the broken navbar')).toEqual({
      taskType: 'reproduce',
      command: 'Test and reproduce the issue',
    });
    expect(inferAgentTask(undefined, 'there is an error on login')).toMatchObject({
      taskType: 'reproduce',
    });
    expect(inferAgentTask('reproduce the crash')).toMatchObject({ taskType: 'reproduce' });
  });

  it('defaults to implement', () => {
    expect(inferAgentTask('Add a settings page')).toEqual({
      taskType: 'implement',
      command: 'Proceed with implementation',
    });
    expect(inferAgentTask()).toMatchObject({ taskType: 'implement' });
  });

  it('matches review before bug when both keywords appear', () => {
    // 'review' is checked first, mirroring the original inline heuristic.
    expect(inferAgentTask('review the bug fix')).toMatchObject({ taskType: 'review' });
  });
});
