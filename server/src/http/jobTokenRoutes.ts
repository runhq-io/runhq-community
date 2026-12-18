/**
 * The `/api/jobs/:id/...` routes the `runhq` CLI calls from a job terminal.
 * A job terminal has no user session: these routes verify the per-job ready
 * token (X-RunHQ-Job-Token) themselves, so the session-auth middleware lets a
 * token-bearing request through to them (and only to them).
 *
 * The CLI's built-in verbs are listed here; every command family names its own
 * routes (services/runhqCli.ts RunhqCliCommand.jobTokenRoutes), so a family
 * is never in the CLI without them (analytics and marketing once were, and
 * every call they made was refused with "Token required").
 */
import { runhqCliCommands, type RunhqCliCommand } from '../services/runhqCli.js';

/** What the script itself calls (services/runhqCli.ts): marking the job done, and its words to the people watching. */
const BUILTIN_ROUTES = ['ready-for-review', 'say', 'milestone'];

/** Whether a path is a job-token route of a server whose CLI has `editionCommands` (ServerEdition.cliCommands) too. */
export function jobTokenRouteMatcher(editionCommands: readonly RunhqCliCommand[] = []): (path: string) => boolean {
  const routes = [...BUILTIN_ROUTES, ...runhqCliCommands(editionCommands).flatMap((c) => c.jobTokenRoutes)];
  const re = new RegExp('^/api/jobs/[^/]+/(?:' + routes.join('|') + ')$');
  return (path) => re.test(path);
}
