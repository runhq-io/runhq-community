/**
 * The coder pane's two views — `chat` (the Formatted view, every job's default)
 * and `terminal` (reached from the job's [⋯] menu) — as a host stores what this
 * person picked on one job. Where that is kept (the browser's storage on the
 * web, AsyncStorage in the app) is each host's business.
 */

export type CoderPaneView = 'chat' | 'terminal';

export const asCoderPaneView = (stored: unknown): CoderPaneView | null =>
  stored === 'chat' || stored === 'terminal' ? stored : null;
