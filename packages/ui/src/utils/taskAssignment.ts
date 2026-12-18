/**
 * How a task created with "Create & start" becomes a job, shared by the web's
 * New task (CreateTodoModal / TodoView) and the app's New task so both start the
 * same job from the same task: the kind of work the task reads as, and the
 * command the agent is given for it. Pure.
 */

export type AgentTaskType = 'reproduce' | 'review' | 'implement';

/** The task type a title/description reads as, and the command that starts it. */
export function inferAgentTask(
  title?: string,
  description?: string,
): { taskType: AgentTaskType; command: string } {
  const text = `${title || ''} ${description || ''}`.toLowerCase();
  if (text.includes('review') || text.includes('check if') || text.includes('verify')) {
    return { taskType: 'review', command: 'Review and see if the issue has been resolved' };
  }
  if (
    text.includes('bug') || text.includes('fix') || text.includes('error') ||
    text.includes('broken') || text.includes('reproduce') || text.includes('repro')
  ) {
    return { taskType: 'reproduce', command: 'Test and reproduce the issue' };
  }
  return { taskType: 'implement', command: 'Proceed with implementation' };
}
