import { describe, expect, it } from 'vitest';
import { inferAgentTask } from './taskAssignment';

describe('inferAgentTask', () => {
  it('reads a review, a bug, or anything else as implementation', () => {
    expect(inferAgentTask('Check if the export still works').taskType).toBe('review');
    expect(inferAgentTask('Fix the broken navbar').taskType).toBe('reproduce');
    expect(inferAgentTask('Add CSV export').taskType).toBe('implement');
  });

  it('reads the description too, and gives the command for the kind of work', () => {
    expect(inferAgentTask(undefined, 'there is a bug in login')).toEqual({
      taskType: 'reproduce',
      command: 'Test and reproduce the issue',
    });
  });
});
