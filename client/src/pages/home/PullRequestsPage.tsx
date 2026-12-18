/**
 * PullRequestsPage — the Home hub's "Pull Requests" section. Since the Ship
 * Cockpit redesign this is the three-pane cross-server cockpit (sidebar with
 * awaiting-merge counters, per-project ticket list + deploy strip, ticket
 * detail with summary/audit/session/merge). Kept as a re-export so the
 * section's module identity — and every consumer/mock of this path — is
 * unchanged.
 */
export { ShipCockpitPage as PullRequestsPage } from './shipCockpit/ShipCockpitPage';
