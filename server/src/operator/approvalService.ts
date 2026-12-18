import { and, eq, lt } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { operatorApprovals, type OperatorApprovalRow } from '../db/schema.js';
import type { WorkflowPatch } from '@runhq/server-protocol';

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export class ApprovalNotFoundError extends Error {
  constructor(id: string) {
    super(`approval not found: ${id}`);
    this.name = 'ApprovalNotFoundError';
  }
}

export class ApprovalNotPendingError extends Error {
  constructor(id: string, status: string) {
    super(`approval ${id} is ${status}, not pending`);
    this.name = 'ApprovalNotPendingError';
  }
}

export interface RequestApprovalInput {
  turnId: string;
  channelId: string;
  workflowId: string;
  baseVersion: number;
  patch: WorkflowPatch;
  diffSummary: string;
  cardMessageId: string;
  /**
   * Optional caller-supplied approval id. Used by flows that need to know the
   * approval id before the row exists (e.g. to embed it in an `approval_card`
   * chat message that is posted before the approval row is inserted). When
   * omitted, a new id is generated.
   */
  approvalId?: string;
  /**
   * Optional caller-supplied expiry timestamp. Used by flows that announced
   * the expiry (e.g. on an approval card) before the row was inserted, so the
   * row matches the announced value exactly. When omitted, the service's clock
   * + {@link APPROVAL_TTL_MS} is used.
   */
  expiresAt?: number;
}

export interface RequestApprovalResult {
  approvalId: string;
  expiresAt: number;
}

export interface ApprovalServiceClock {
  now: () => number;
}

export class OperatorApprovalService {
  private clock: ApprovalServiceClock;

  constructor(
    private db: DrizzleDb,
    clock?: ApprovalServiceClock,
  ) {
    this.clock = clock ?? { now: () => Date.now() };
  }

  request(input: RequestApprovalInput): RequestApprovalResult {
    const approvalId = input.approvalId ?? ids.operatorApproval();
    const now = this.clock.now();
    const expiresAt = input.expiresAt ?? now + APPROVAL_TTL_MS;
    this.db
      .insert(operatorApprovals)
      .values({
        id: approvalId,
        turnId: input.turnId,
        channelId: input.channelId,
        workflowId: input.workflowId,
        baseVersion: input.baseVersion,
        patchJson: JSON.stringify(input.patch),
        diffSummary: input.diffSummary,
        cardMessageId: input.cardMessageId,
        status: 'pending',
        createdAt: now,
        expiresAt,
      })
      .run();
    return { approvalId, expiresAt };
  }

  approve(approvalId: string, userId: string): OperatorApprovalRow {
    return this.transition(approvalId, 'approved', userId);
  }

  reject(approvalId: string, userId: string): OperatorApprovalRow {
    return this.transition(approvalId, 'rejected', userId);
  }

  private transition(
    approvalId: string,
    target: 'approved' | 'rejected',
    userId: string,
  ): OperatorApprovalRow {
    return this.db.transaction((tx) => {
      const rows = tx
        .select()
        .from(operatorApprovals)
        .where(eq(operatorApprovals.id, approvalId))
        .all();
      if (rows.length === 0) throw new ApprovalNotFoundError(approvalId);
      const row = rows[0];
      if (row.status !== 'pending') {
        throw new ApprovalNotPendingError(approvalId, row.status);
      }
      const now = this.clock.now();
      tx.update(operatorApprovals)
        .set({
          status: target,
          approvedBy: userId,
          resolvedAt: now,
        })
        .where(eq(operatorApprovals.id, approvalId))
        .run();
      return { ...row, status: target, approvedBy: userId, resolvedAt: now };
    });
  }

  getById(id: string): OperatorApprovalRow | undefined {
    return this.db
      .select()
      .from(operatorApprovals)
      .where(eq(operatorApprovals.id, id))
      .all()[0];
  }

  expirePending(currentTimeMs: number): number {
    const result = this.db
      .update(operatorApprovals)
      .set({
        status: 'expired',
        resolvedAt: currentTimeMs,
      })
      .where(
        and(
          eq(operatorApprovals.status, 'pending'),
          lt(operatorApprovals.expiresAt, currentTimeMs),
        ),
      )
      .run() as unknown as { changes?: number };
    return result.changes ?? 0;
  }
}
