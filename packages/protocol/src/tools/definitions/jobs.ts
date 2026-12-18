import { defineTool } from '../types.js';

export const jobsTool = defineTool({
  id: 'jobs',
  label: 'Jobs',
  segment: 'jobs',
  description: 'Live agent sessions',
  summary:
    'Every agent session on this project, live: the coder pane, its terminal, the branch it is on and '
    + 'the pull request it opened. This is where you answer an agent that is stuck.',
  category: 'workspace',
  keywords: ['agent', 'claude', 'codex', 'terminal', 'session', 'coder', 'worker'],
  status: 'stable',
  placement: 'strip',
  // "working", not "active": Active is the list's tab for every started job,
  // idle ones included; this counts only those an agent is working on now.
  activity: { label: 'working', singular: 'job actively working', plural: 'jobs actively working' },
  // No `waiting`: jobs not merged yet are a filter in the list (its [⋯]), not a
  // red count on the tab.
  dashboard: [
    { key: 'active', title: 'Active jobs', surfaces: ['project', 'server'], weight: 130, size: 'metric' },
    { key: 'needsHelp', title: 'Needs your help', surfaces: ['project'], weight: 210, size: 'panel' },
  ],
});
