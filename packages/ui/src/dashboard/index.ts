/**
 * The dashboards' shared, pure layer — the project Overview's and the Server
 * Dashboard's figures, feed, SDK verdict and card selection — used by the web
 * client and the app alike, so the two can never disagree about a project.
 */
export * from './projectStats';
export * from './cards';
export { formatCompact } from '../lib/formatCompact';
