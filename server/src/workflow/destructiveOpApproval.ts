/**
 * PendingApprovalStore
 *
 * In-memory store backing the typed destructive-op approval channel for
 * `modify_workflow`. The previous flow posted a chat confirmation and then
 * relied on the AGENT interpreting a free-text "yes"/"no" reply itself — an
 * error-prone classification step. This store replaces that with a
 * server-issued opaque token whose decision is recorded explicitly via
 * `POST /api/workflow-approvals/:token`.
 *
 *   issue(jobId, { scopeHash }) → { token, decision: Promise<ApprovalDecision> }
 *
 * `scopeHash` is the existing `hashApprovedScope(ops, thenTakeEdgeId)` value.
 * It is carried here purely for diagnostics / future replay protection — the
 * authoritative scope-hash binding still lives in `modifyWorkflowTool.ts`
 * (engine.setPendingApproval / _localPendingApprovals). This store only owns
 * the "did the human say yes or no" decision.
 *
 * Every entry is auto-rejected with reason `'timeout'` after `timeoutMs`
 * (default 5 min) so a never-answered prompt cannot leak a pending promise.
 */

import { randomBytes } from 'node:crypto';

export type ApprovalDecision = { decision: 'approve' } | { decision: 'reject'; reason: string };

interface Pending {
  jobId: string;
  scopeHash: string;
  resolve: (d: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PendingApprovalStore {
  private pending = new Map<string, Pending>();
  private readonly timeoutMs: number;

  constructor(opts?: { timeoutMs?: number }) {
    this.timeoutMs = opts?.timeoutMs ?? 5 * 60 * 1000;
  }

  /**
   * Issue a new approval token. The returned `decision` promise resolves when
   * `resolve()` is called with the token, or auto-rejects with `'timeout'`
   * after `timeoutMs`. The promise never rejects — callers `await` a single
   * discriminated-union value.
   */
  issue(jobId: string, args: { scopeHash: string }): { token: string; decision: Promise<ApprovalDecision> } {
    const token = randomBytes(18).toString('base64url');
    let resolve!: (d: ApprovalDecision) => void;
    const decision = new Promise<ApprovalDecision>(r => { resolve = r; });
    const timer = setTimeout(() => {
      if (this.pending.delete(token)) resolve({ decision: 'reject', reason: 'timeout' });
    }, this.timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.pending.set(token, { jobId, scopeHash: args.scopeHash, resolve, timer });
    return { token, decision };
  }

  /** The job a live token was issued for (null: unknown, resolved or timed out). */
  jobOf(token: string): string | null {
    return this.pending.get(token)?.jobId ?? null;
  }

  /**
   * Record an explicit decision for `token`. One-shot: returns `true` on the
   * first call for a live token, `false` for an unknown / already-resolved /
   * timed-out token.
   */
  resolve(token: string, decision: 'approve' | 'reject', reason?: string): boolean {
    const p = this.pending.get(token);
    if (!p) return false;
    this.pending.delete(token);
    clearTimeout(p.timer);
    p.resolve(decision === 'approve' ? { decision: 'approve' } : { decision: 'reject', reason: reason ?? '' });
    return true;
  }
}
