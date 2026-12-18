/**
 * Approval gates: actions an agent may only
 * take after a person says yes — git push to a protected branch, deploys,
 * sandbox escapes, reaching a host off the egress allowlist.
 *
 * Two surfaces carry them, by where the action happens:
 *
 *  - Inside a coder CLI's own tool call (a Bash `git push`, a deploy command):
 *    the CLI's own permission system asks — RunHQ's PreToolUse hook answers
 *    `ask` (claudeGateHook.mts), and the ask reaches the chat's existing
 *    approval card (claudeSessions/toolApproval.ts) exactly like any other
 *    tool approval, or the CLI's own dialog in a terminal.
 *  - Outside any coder (the egress proxy, a deploy an assistant triggers):
 *    this queue. `request` holds the action until a person answers through
 *    whatever surface the composition root wires to `onChange`/`answer`
 *    (an HTTP route + a WS event the client renders as the same approval
 *    card). Nobody answering within `timeoutMs` is a denial: gates fail
 *    closed.
 */
import { randomUUID } from 'node:crypto';
import type { ApprovalGatePolicy } from '../../edition/agentSafety.js';

export type ApprovalKind = 'egress-host' | 'deploy' | 'git-push' | 'sandbox-escape';

export type ApprovalDecision = 'allow' | 'allowAlways' | 'deny';

export interface ApprovalRequest {
  kind: ApprovalKind;
  projectId: string | null;
  jobId: string | null;
  /** What exactly is asked about: `host:port`, the environment, the refspec. */
  subject: string;
  /** One sentence for the person. */
  summary: string;
  /** Whether "Always allow" may be offered (it persists — e.g. adds the host to the project's allowlist). */
  offerAlways?: boolean;
}

export interface PendingApproval extends ApprovalRequest {
  id: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovalGate {
  request(req: ApprovalRequest): Promise<ApprovalDecision>;
}

/** Whether the edition's policy gates this kind of action. */
export function gateRequired(policy: ApprovalGatePolicy, kind: ApprovalKind): boolean {
  switch (kind) {
    case 'egress-host':
      return policy.newEgressHost;
    case 'deploy':
      return policy.deploy;
    case 'git-push':
      return policy.gitPushProtected;
    case 'sandbox-escape':
      return policy.sandboxEscape;
  }
}

export interface ApprovalQueueOptions {
  /** How long a request waits for a person before it is denied. Default 10 minutes. */
  timeoutMs?: number;
  now?: () => number;
  /** Called whenever the set of pending approvals changes (push it to clients). */
  onChange?: (pending: PendingApproval[]) => void;
}

interface Entry {
  approval: PendingApproval;
  waiters: Array<(d: ApprovalDecision) => void>;
  timer: NodeJS.Timeout;
}

export class ApprovalQueue implements ApprovalGate {
  private readonly entries = new Map<string, Entry>();
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: ApprovalQueueOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  private key(req: ApprovalRequest): string {
    return JSON.stringify([req.kind, req.projectId, req.jobId, req.subject]);
  }

  /**
   * Hold until a person answers. Identical pending requests (same kind,
   * project, job and subject — e.g. a package manager opening ten
   * connections to one host) share ONE approval and one answer.
   */
  request(req: ApprovalRequest): Promise<ApprovalDecision> {
    const existing = [...this.entries.values()].find((e) => this.key(e.approval) === this.key(req));
    if (existing) return new Promise((resolve) => existing.waiters.push(resolve));
    const createdAt = this.now();
    const approval: PendingApproval = { ...req, id: randomUUID(), createdAt, expiresAt: createdAt + this.timeoutMs };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(approval.id, 'deny'), this.timeoutMs);
      timer.unref?.();
      this.entries.set(approval.id, { approval, waiters: [resolve], timer });
      this.changed();
    });
  }

  list(filter: { projectId?: string; jobId?: string } = {}): PendingApproval[] {
    return [...this.entries.values()]
      .map((e) => e.approval)
      .filter((a) => (filter.projectId === undefined || a.projectId === filter.projectId) && (filter.jobId === undefined || a.jobId === filter.jobId))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** A person's answer. False when the approval is unknown or already settled. "Always" is downgraded to a one-off allow where it wasn't offered. */
  answer(id: string, decision: ApprovalDecision): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    const effective = decision === 'allowAlways' && !entry.approval.offerAlways ? 'allow' : decision;
    this.settle(id, effective);
    return true;
  }

  /** Deny everything a job is waiting on (the job ended). */
  cancelForJob(jobId: string): void {
    for (const entry of [...this.entries.values()]) if (entry.approval.jobId === jobId) this.settle(entry.approval.id, 'deny');
  }

  private settle(id: string, decision: ApprovalDecision): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    for (const w of entry.waiters) w(decision);
    this.changed();
  }

  private changed(): void {
    this.opts.onChange?.(this.list());
  }
}

/**
 * The gate an edition's policy implies: a queue's `request` when the policy
 * gates `kind`, otherwise immediate `allow` (today's behaviour).
 */
export function gateFor(policy: ApprovalGatePolicy, gate: ApprovalGate | undefined, kind: ApprovalKind): (req: Omit<ApprovalRequest, 'kind'>) => Promise<ApprovalDecision> {
  if (!gateRequired(policy, kind)) return async () => 'allow';
  if (!gate) return async () => 'deny';
  return (req) => gate.request({ ...req, kind });
}
