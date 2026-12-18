import { defineTool } from '../types.js';

/**
 * Reports — who did what on this project's tasks, and when.
 *
 * It used to be a server-wide page reached from the Server Dashboard, drawn as
 * an overlay over whatever the main area held. That overlay outlived every
 * navigation that did not explicitly close it, so picking another tool left it
 * covering the tool you picked. It is a tool now: a tab on the strip like any
 * other, mounted by the same host, so switching away from it is simply
 * switching tools.
 *
 * Scoped to the project, which the data supports natively: every activity row
 * and comment belongs to a task, and every task to a workspace project.
 *
 * Errors (once its own tool) is a section here: what the project's app throws,
 * in the browser and on its servers, grouped by cause, each fixable by a job.
 * Reports as a whole does not require the SDK (Members and Activity read the
 * project's tasks); the Errors section says so itself when it is missing.
 */
export const reportsTool = defineTool({
  id: 'reports',
  label: 'Reports',
  segment: 'reports',
  description: 'Who did what, and what your app throws',
  summary:
    'Per-member activity on the project’s tasks — created, completed, agents assigned, comments — '
    + 'charted by day, week or month over any range, with a filterable log of every change. '
    + 'Errors: every uncaught error the RunHQ SDK sees in the browser and every one your servers report, '
    + 'grouped by cause, with how often it happens, how many people it hits and the latest stack; '
    + 'one click files the fix and starts a job on it.',
  category: 'project',
  keywords: [
    'activity', 'activity log', 'audit', 'members', 'contributions', 'team', 'stats', 'history', 'timeline',
    'errors', 'exceptions', 'crashes', 'bugs', 'stack trace', 'stacktrace', 'sentry', 'rollbar', 'new relic',
    'monitoring', 'error tracking', 'crash reporting', 'regressions', 'incidents', 'uncaught', 'console errors',
  ],
  status: 'stable',
  placement: 'library',
});
