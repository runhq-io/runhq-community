import { defineTool } from '../types.js';

/**
 * Tickets: every piece of work filed on the project, whoever filed it — staff,
 * the public widget, an automation — and where it stands: waiting for an
 * agent, with one, in review, merged, or live on which environment. Jobs is
 * the agent sessions; this is the work they are for.
 *
 * The id stays `todo` (saved layouts, dashboard card ids and the todo channel
 * type all name it); the URL is `/tickets`, and an old `/todo` link resolves
 * through the id.
 */
export const todoTool = defineTool({
  id: 'todo',
  label: 'Tickets',
  segment: 'tickets',
  description: 'Every ticket and where it stands',
  summary:
    'Every ticket on the project, from staff, the public widget or an automation: which have an agent, '
    + 'which are waiting for one, and which are in review, merged or live on staging or production.',
  category: 'workspace',
  keywords: ['ticket', 'task', 'todo', 'backlog', 'issue', 'request', 'bug', 'board'],
  status: 'stable',
  placement: 'strip',
  dashboard: [
    { key: 'open', title: 'Open tickets', surfaces: ['project', 'server'], weight: 110, size: 'metric' },
    { key: 'review', title: 'Awaiting review', surfaces: ['project', 'server'], weight: 120, size: 'metric' },
    // The same fact as `review`, as a LIST: the count says how much is
    // waiting, the panel says what. Both, because the row of figures is
    // scanned and the panel is acted on.
    { key: 'reviewList', title: 'Awaiting review', surfaces: ['project'], weight: 220, size: 'panel' },
  ],
});
