/**
 * Who a process runs as when jobs are isolated.
 *
 * Every process the server starts on someone's behalf belongs to exactly one principal:
 *
 *  - `job`: every process of a job — its terminals, its coder chat, the workflow's shells, its preview and deploy
 *    commands. One OS user per job, so no job can read another's environment, files or processes, a teammate's or
 *    the same member's.
 *  - `member`: a member's personal, job-less terminal.
 *  - `service`: work the server starts that belongs to no job and no member (a headless coder reading a worktree,
 *    an Evolve reading, a boot hook, the server's own git in a shared tree). One fixed unprivileged user: never
 *    root. It runs code from the shared trees, so it is trusted exactly as much as any collaborative job.
 *  - `tool`: a third-party integration the server runs for the workspace (an MCP server, an OpenClaw gateway): an
 *    account of its own per integration, in no shared group, so its secrets are no job's and no job's code is its.
 *
 * The job principal is read from the launch's environment: `RUNHQ_JOB_ID` is set by the one definition of a job's
 * shell env (coderJobEnv.ts / TerminalSessionManager) for every surface that spawns a job's process, so it is the
 * job binding itself, not a parallel plumbing of it.
 */
import { createHash } from 'node:crypto';

export type Principal =
  | { readonly kind: 'job'; readonly id: string }
  | { readonly kind: 'member'; readonly id: string }
  | { readonly kind: 'tool'; readonly id: string }
  | { readonly kind: 'service' };

export const SERVICE_PRINCIPAL: Principal = Object.freeze({ kind: 'service' });

export function jobPrincipal(jobId: string): Principal {
  return { kind: 'job', id: jobId };
}

export function memberPrincipal(userId: string): Principal {
  return { kind: 'member', id: userId };
}

/**
 * A third-party integration's own account (`toolPrincipal('mcp', agentId, server)`, `toolPrincipal('openclaw',
 * agentId)`). The id names a home directory, so it is reduced to a safe file name; a hash keeps distinct inputs apart.
 */
export function toolPrincipal(...parts: string[]): Principal {
  const raw = parts.join(':');
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return { kind: 'tool', id: `${safe}-${digest}` };
}

/** The stable key a principal's account, home and socket are filed under. */
export function principalKey(p: Principal): string {
  return p.kind === 'service' ? 'service' : `${p.kind}:${p.id}`;
}

export function samePrincipal(a: Principal, b: Principal): boolean {
  return principalKey(a) === principalKey(b);
}

/**
 * The principal a launch environment names: the job of `RUNHQ_JOB_ID` when set, else the service principal. A
 * caller that knows better (a member's own terminal) passes the principal explicitly instead.
 */
export function principalFromEnv(env: NodeJS.ProcessEnv | Record<string, string> | undefined): Principal {
  const jobId = env?.RUNHQ_JOB_ID;
  return typeof jobId === 'string' && jobId.length > 0 ? jobPrincipal(jobId) : SERVICE_PRINCIPAL;
}

/**
 * The passwd account name of a principal: unique by construction (the uid is), short, and telling (`j200017` is a
 * job, `m100003` a member). The service account has a fixed name; `t` is a tool.
 */
export function accountNameFor(p: Principal, uid: number): string {
  if (p.kind === 'service') return 'runhq-svc';
  return `${p.kind === 'job' ? 'j' : p.kind === 'member' ? 'm' : 't'}${uid}`;
}
