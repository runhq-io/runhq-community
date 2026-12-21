/**
 * The shell's navigation rules, shared by the web's channel pane and the
 * app's server drawer: the order projects are listed in, the member's saved
 * server order, and which server the switcher lists first.
 *
 * The pane lists PROJECTS — one row each, which opens the project where it
 * was left. A project's tools are the top bar's strip, never rows here.
 */
export { orderProjects } from './orderProjects';
export { quickSwitchList, SWITCHER_VISIBLE_ROWS, isServerOnline } from './serverSwitcher';
export type { SwitchableServer } from './serverSwitcher';
export { sortBySavedServerOrder } from './serverOrder';
export type { OrderableServer } from './serverOrder';

/** What the pane says when the server has no projects. */
export const NO_PROJECTS_LABEL = 'No projects yet';

/**
 * The Server Dashboard as the shell names it — the row above every project,
 * the top bar's heading and the page's own title say the same thing. (The
 * Account Dashboard is the Home hub's landing; naming both by their scope is
 * what keeps them apart.)
 */
export const SERVER_DASHBOARD_LABEL = 'Server Dashboard';
