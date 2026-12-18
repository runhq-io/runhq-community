import { Hono } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { RouteDeps, Variables } from './deps.js';
import { socketPrincipalOf } from '../../services/principals/PrincipalSockets.js';
import { resolveJobReadyTokenSecret, verifyJobReadyToken } from '../../services/jobReadyToken.js';
import type { RepoRef } from '../../edition/contracts.js';

/**
 * Loopback credential endpoint for the in-container git credential helper.
 * Mounted under /api/internal/ so it bypasses user auth (see http/server.ts
 * auth middleware). Authorized by who is asking (below) — a principal's own socket, a job's own token, or the
 * server's own secret, none of which leaves the container — so the internet-exposed route is safe.
 *
 * A JOB gets a token for its own project's repository and for nothing else (a private browser job's repository is not
 * another job's to push to or read). A PRIVATE browser job gets none at all (it publishes through the server). Which job is asking is never what the caller says: it is the principal whose
 * own Unix socket the request arrived on (isolated jobs: the kernel's word), or, over loopback, the job id proven by
 * that job's own ready token (`RUNHQ_JOB_ID` + `RUNHQ_READY_TOKEN`, which the helper sends). A caller that is no job
 * — a member's own terminal (its socket), the server's own git, boot hooks (their socket) — keeps the workspace's
 * linked repositories; without a socket only the server's own secret (`X-RunHQ-Cred`) proves that, and that secret
 * is never in a job's reach (not bound into sandboxes, not in a job's environment; under Isolate jobs it is root's
 * 0600 file). Anything else is 401.
 */
export function createGitCredentialRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { projectService, github, gitCredentialSecret } = deps;

  const readySecret = resolveJobReadyTokenSecret({ gitCredentialSecret, serverToken: deps.config?.serverToken, staticToken: deps.config?.staticToken });

  api.get('/internal/git-credential', async (c) => {
    // Isolated jobs cannot read the secret file (it is root's): the request's arrival on a
    // principal's own Unix socket is their credential — the kernel's word, not a header's.
    const principal = socketPrincipalOf((c.env as { incoming?: IncomingMessage } | undefined)?.incoming);
    /** The job asking, when a job is asking (null: a member's terminal, the server, a boot hook). */
    let callerJobId: string | null = null;
    if (principal) {
      // The socket says who is asking; nothing the request carries changes it.
      if (principal.kind === 'job') callerJobId = principal.id;
    } else {
      const claimedJob = c.req.header('X-RunHQ-Job-Id');
      const provided = c.req.header('X-RunHQ-Cred');
      if (claimedJob) {
        // A job, proven by its own ready token (what its environment holds): scoped to its project below.
        if (!verifyJobReadyToken(claimedJob, c.req.header('X-RunHQ-Job-Token'), readySecret)) return c.json({ error: 'unauthorized' }, 401);
        callerJobId = claimedJob;
      } else {
        // No job identity: only the server's own credential, which no job can hold, answers for the workspace.
        if (!gitCredentialSecret || !provided) return c.json({ error: 'unauthorized' }, 401);
        const a = Buffer.from(provided);
        const b = Buffer.from(gitCredentialSecret);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return c.json({ error: 'unauthorized' }, 401);
      }
    }

    // A private browser job (services/privacy/JobPrivacy.ts) holds NO git credential at all: what it drives is its
    // member's signed-in browser, and a credential would let it (or a page steering it) add a remote and push what it
    // read out of the browser, past publishPrivateBranch. Its work reaches the shared repository only through that
    // server-side publish. Decided by the job identity proven above (its socket or its own ready token), before any
    // lookup.
    if (callerJobId && deps.jobPrivacy?.holderOfJob(callerJobId)) {
      return c.json({ error: 'private browser jobs get no git credentials' }, 403);
    }

    if (!projectService || !github) return c.json({ error: 'github not configured' }, 503);

    // Only the host these credentials are for (github.com, or the configured
    // GitHub Enterprise host): a token never goes to a host it was not made for.
    if (c.req.query('host') !== github.gitHost) return c.json({ error: 'unsupported host' }, 400);
    const rawPath = (c.req.query('path') ?? '').replace(/\.git$/, '');
    const [owner, repo] = rawPath.split('/');
    if (!owner || !repo) return c.json({ error: 'bad path' }, 400);

    // Several RunHQ projects can link the same repo, each (in the cloud) with
    // its own GitHub App installation, and a stale link from a previous App
    // install can linger (its old installation no longer authorizes a token).
    // The credential helper only knows the repo — not which project the git
    // command belongs to — so gather every distinct link (most-recently-linked
    // first) and try each until one still yields a token. A single stale or
    // ungranted installation must not block a valid one. A link made without
    // an installation (Community) is one ref, whatever project holds it.
    let linked = projectService.getAllByGithubRepo(owner, repo);
    if (callerJobId) {
      // A job: its own project's repository only, through its own project's link.
      const job = deps.jobService?.get(callerJobId);
      // A customer ticket's job never holds a git credential (an untrusted operator).
      if (job?.untrusted) return c.json({ error: 'untrusted jobs get no git credentials' }, 403);
      linked = job ? linked.filter((p) => p.id === job.projectId) : [];
      if (linked.length === 0) return c.json({ error: 'not this job’s repository' }, 403);
    }
    // Keyed by installation: one ref per installation (cloud), or the one
    // installation-less ref every Community link of this repo shares.
    const refs = new Map<string, RepoRef>();
    for (const p of linked) {
      if (!p.github) continue;
      const installationId = typeof p.github.installationId === 'number' ? p.github.installationId : null;
      refs.set(String(installationId ?? ''), { owner, repo, ...(installationId !== null ? { installationId } : {}) });
    }
    if (refs.size === 0) return c.json({ error: 'repo not linked' }, 404);

    for (const ref of refs.values()) {
      try {
        // In the cloud the token is scoped to THIS repo only (review findings
        // 3 & 4): it is exposed to git inside the workspace container, so
        // bounding it to the one linked repo stops a member with terminal
        // access from reusing it against other repos the installation can
        // reach. The per-user ACCESS decision already happened at link time.
        const { token } = await github.tokenFor(ref);
        return c.json({ username: 'x-access-token', password: token });
      } catch {
        // This link didn't yield a token (stale link / revoked grant / no
        // credential); try the next one before giving up.
      }
    }
    return c.json({ error: 'token mint failed' }, 502);
  });

  return api;
}
