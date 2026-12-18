import { defineTool } from '../types.js';

/**
 * Overview — the project at a glance, and where a project opens.
 *
 * Not to be confused with the channel pane's WORKBENCH row, which is the
 * section this tool sits in: the way to every tool without a quick-access row
 * of its own. The row is the place, this is the page it opens by default, and
 * they are named separately on purpose — "Workbench" in the left pane,
 * "Overview" on the tab in the top bar. `channelGroups.ts` owns the row's
 * name; nothing derives one from the other.
 *
 * "workbench" is a keyword here so the library finds this tool by the name of
 * the section it lives in.
 */
export const overviewTool = defineTool({
  id: 'overview',
  label: 'Overview',
  segment: 'overview',
  description: "What needs you, what's running, what shipped",
  summary:
    'One page for the whole project: what is waiting on a human, which agents are working right now, '
    + 'what shipped recently, and the figures every other tool contributes.',
  category: 'project',
  keywords: ['workbench', 'dashboard', 'home', 'summary', 'at a glance', 'status'],
  status: 'stable',
  placement: 'strip',
});
