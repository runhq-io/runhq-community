import type { RepoBranchStatus, RepoBranchStatuses, RepoBranchSummary } from '@runhq/server-protocol';
import { workspaceConnection } from '../api/workspaceConnection';
import type { RepoConn } from './conn';
import { AI_SIGN_IN_REQUIRED_CODE } from '../platform/purchases';
import { useServerStatusStore } from '../stores/serverStatusStore';

/**
 * The connected workspace server's request helpers. `buildUrl`/`getHeaders`
 * carry the machine-routing pin — the `fly_instance_id` query param and the
 * `fly-force-instance-id` header — so every repo request lands on the SAME Fly
 * machine as the rest of the app. A workspace server can transiently have more
 * than one machine in its Fly app (e.g. a leftover machine after a rebuild); an
 * un-pinned request round-robins across them and can be answered by a stale one
 * that has diverged git state. That surfaced as the Git tab reporting "No
 * worktrees" (or 404s on branch-summary) while the real machine held the data.
 * These are the same helpers `serverApi` uses for every other machine-routed call.
 */
function conn(): RepoConn | null {
  return workspaceConnection();
}

/**
 * A repo request that could not complete. Distinguishes the *failure* of a
 * request (no connection, HTTP error, network/parse failure) from a request
 * that *succeeded but returned no data* (e.g. an unlinked project → empty
 * commit list). Callers need that distinction to show "couldn't load — retry"
 * versus "no repository — integrate GitHub" instead of an indefinite spinner.
 */
export class RepoRequestError extends Error {
  constructor(
    readonly kind: 'no-connection' | 'http' | 'network',
    message: string,
    readonly httpStatus?: number,
    /**
     * The server's own `code` from a `{ success:false, error, code }` body,
     * when it sent one. A status alone is ambiguous: a 404 is both "this route
     * does not exist on an older server" AND "this ref/file does not exist",
     * and telling a reviewer to upgrade their server because they picked a
     * deleted branch is the wrong answer.
     */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'RepoRequestError';
  }
}

/**
 * Fetch `{ success, data }` JSON from the connected workspace server.
 * THROWS `RepoRequestError` on any failure (no connection, non-2xx, network
 * drop, malformed body) — it never silently resolves to null on failure, so a
 * rejected request can never be mistaken for "still loading". A successful
 * response with `data: null` resolves to null (a legitimate empty result).
 */
export async function requestJson<T>(pathSuffix: string): Promise<T | null> {
  const c = conn();
  if (!c) throw new RepoRequestError('no-connection', 'Not connected to the workspace server.');
  let res: Response;
  try {
    res = await fetch(c.buildUrl(pathSuffix), { headers: c.getHeaders() });
  } catch (err) {
    throw new RepoRequestError('network', err instanceof Error ? err.message : 'Network request failed');
  }
  if (!res.ok) {
    // Read the body for the server's structured reason before giving up on it.
    const failure = await res.json().catch(() => null);
    throw new RepoRequestError(
      'http',
      failure?.error || `Server responded ${res.status}`,
      res.status,
      typeof failure?.code === 'string' ? failure.code : undefined,
    );
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    throw new RepoRequestError('network', 'Malformed response from the workspace server.');
  }
  return (body?.data ?? null) as T | null;
}

/**
 * Send a mutating (`POST`/`DELETE`/…) request with a JSON body to the connected
 * workspace server and return its `data`. Mirrors {@link requestJson}'s failure
 * contract — THROWS `RepoRequestError` on any failure — but additionally surfaces
 * the server's `{ success:false, error }` message on a non-2xx so callers can
 * show why a mutation was refused (e.g. a permission error), not just the status.
 */
export async function mutateJson<T>(pathSuffix: string, method: string, payload: unknown): Promise<T | null> {
  const c = conn();
  if (!c) throw new RepoRequestError('no-connection', 'Not connected to the workspace server.');
  let res: Response;
  try {
    res = await fetch(c.buildUrl(pathSuffix), {
      method,
      headers: c.getHeaders('application/json'),
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new RepoRequestError('network', err instanceof Error ? err.message : 'Network request failed');
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    // No model to answer with: re-read the server's AI state, so the sign-in row shows.
    if (body?.code === AI_SIGN_IN_REQUIRED_CODE) void useServerStatusStore.getState().recheckServerInfo();
    throw new RepoRequestError('http', body?.error || `Server responded ${res.status}`, res.status);
  }
  return (body?.data ?? null) as T | null;
}

/**
 * A bulk status read, plus which branches the answer's `conflictsWithBase` was
 * actually COMPUTED for. Callers can't infer that from the value: `null` means
 * both "not asked" and "unknown", and a caller that overwrites a known conflict
 * answer with a not-asked `null` silently strips the "Resolve conflicts" button.
 */
export interface BranchStatusesResult extends RepoBranchStatuses {
  conflictsComputedFor: string[];
}

/**
 * Whether this workspace server predates the bulk `branch-statuses` endpoint.
 * A workspace runs a Fly machine image that is upgraded independently of the
 * web client, so "new client + old server" is a routine state, not an edge case.
 * Latched per session on the first 404 so we probe the missing route only once.
 */
let bulkUnsupported = false;
export const bulkStatusUnsupported = () => bulkUnsupported;
/** Re-probe on the next read (e.g. after switching workspace servers). */
export const resetRepoApiCapabilities = () => { bulkUnsupported = false; };

/** Concurrent legacy per-branch reads. Old servers get correctness, not speed. */
const LEGACY_CONCURRENCY = 3;

/**
 * The job/task header's merge signals for many branches in ONE round-trip.
 *
 * A POST (not a GET) because the branch list is unbounded and branch names
 * contain `/`. `conflictsFor` opts specific branches into the server's expensive
 * `git merge-tree` probe — pass only the branch actually on screen, so warming
 * the rest never runs an in-memory merge.
 *
 * Falls back to the old per-branch `branch-summary` endpoint when the workspace
 * server is too old to know this route. Without that, a new client against an
 * old machine image would have NO merge signals at all — and the header, unable
 * to tell "merged" from "unknown", would offer a Merge button on an already
 * merged branch and a "New PR" button next to an open PR.
 */
export async function fetchBranchStatuses(
  projectId: string,
  branches: string[],
  opts?: { conflictsFor?: string[] },
): Promise<BranchStatusesResult | null> {
  if (!bulkUnsupported) {
    try {
      const data = await mutateJson<RepoBranchStatuses>(
        `/api/projects/${projectId}/repo/branch-statuses`,
        'POST',
        { branches, conflictsFor: opts?.conflictsFor },
      );
      if (!data) return null;
      return { ...data, conflictsComputedFor: opts?.conflictsFor ?? [] };
    } catch (err) {
      if (!(err instanceof RepoRequestError && err.httpStatus === 404)) throw err;
      bulkUnsupported = true;
    }
  }
  return fetchBranchStatusesLegacy(projectId, branches);
}

/**
 * Old-server path: one `branch-summary` per branch, mapped down to the lean
 * shape. That endpoint always computes `conflictsWithBase`, so every branch it
 * answers for counts as conflict-computed.
 */
async function fetchBranchStatusesLegacy(projectId: string, branches: string[]): Promise<BranchStatusesResult> {
  const statuses: RepoBranchStatus[] = [];
  const unknown: string[] = [];
  const queue = [...branches];
  const workers = Array.from({ length: Math.min(LEGACY_CONCURRENCY, queue.length) }, async () => {
    for (let branch = queue.shift(); branch !== undefined; branch = queue.shift()) {
      try {
        const summary = await requestJson<RepoBranchSummary>(
          `/api/projects/${projectId}/repo/branch-summary?branch=${encodeURIComponent(branch)}`,
        );
        if (!summary) { unknown.push(branch); continue; }
        statuses.push({
          branch: summary.branch,
          baseBranch: summary.baseBranch,
          ahead: summary.ahead,
          mergedIntoBase: summary.mergedIntoBase,
          mergedIntoBaseAt: summary.mergedIntoBaseAt,
          conflictsWithBase: summary.conflictsWithBase,
        });
      } catch {
        unknown.push(branch); // a branch this old server can't summarise
      }
    }
  });
  await Promise.all(workers);
  return { statuses, unknown, conflictsComputedFor: statuses.map((s) => s.branch) };
}
