import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { operatorApprovals } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import {
  OperatorApprovalService,
  ApprovalNotFoundError,
  ApprovalNotPendingError,
} from './approvalService.js';
import type { WorkflowPatch } from '@runhq/server-protocol';

const samplePatch: WorkflowPatch = {
  baseVersion: 1,
  ops: [{ kind: 'remove_node', nodeId: 'n1' }],
};

describe('OperatorApprovalService', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  it('request inserts a pending row and returns id', () => {
    const svc = new OperatorApprovalService(getDb(), { now: () => 1_000 });
    const result = svc.request({
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId: 'wf_x',
      baseVersion: 1,
      patch: samplePatch,
      diffSummary: 'remove_node n1',
      cardMessageId: 'msg_card',
    });
    expect(result.approvalId).toMatch(/^oap_/);
    const row = getDb()
      .select()
      .from(operatorApprovals)
      .where(eq(operatorApprovals.id, result.approvalId))
      .all()[0];
    expect(row.status).toBe('pending');
    expect(row.expiresAt).toBe(1_000 + 24 * 60 * 60 * 1000);
  });

  it('approve transitions pending → approved', () => {
    const svc = new OperatorApprovalService(getDb());
    const { approvalId } = svc.request({
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId: 'wf_x',
      baseVersion: 1,
      patch: samplePatch,
      diffSummary: '',
      cardMessageId: 'msg_x',
    });
    svc.approve(approvalId, 'user_alice');
    const row = getDb()
      .select()
      .from(operatorApprovals)
      .where(eq(operatorApprovals.id, approvalId))
      .all()[0];
    expect(row.status).toBe('approved');
    expect(row.approvedBy).toBe('user_alice');
  });

  it('reject transitions pending → rejected', () => {
    const svc = new OperatorApprovalService(getDb());
    const { approvalId } = svc.request({
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId: 'wf_x',
      baseVersion: 1,
      patch: samplePatch,
      diffSummary: '',
      cardMessageId: 'msg_x',
    });
    svc.reject(approvalId, 'user_alice');
    const row = getDb()
      .select()
      .from(operatorApprovals)
      .where(eq(operatorApprovals.id, approvalId))
      .all()[0];
    expect(row.status).toBe('rejected');
  });

  it('approve on already-resolved row throws ApprovalNotPendingError', () => {
    const svc = new OperatorApprovalService(getDb());
    const { approvalId } = svc.request({
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId: 'wf_x',
      baseVersion: 1,
      patch: samplePatch,
      diffSummary: '',
      cardMessageId: 'msg_x',
    });
    svc.reject(approvalId, 'user_alice');
    expect(() => svc.approve(approvalId, 'user_bob')).toThrow(
      ApprovalNotPendingError,
    );
  });

  it('approve on unknown id throws ApprovalNotFoundError', () => {
    const svc = new OperatorApprovalService(getDb());
    expect(() => svc.approve('oap_unknown', 'user_alice')).toThrow(
      ApprovalNotFoundError,
    );
  });

  it('expirePending marks pending rows past expiresAt', () => {
    const svc = new OperatorApprovalService(getDb(), { now: () => 1_000 });
    const { approvalId } = svc.request({
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId: 'wf_x',
      baseVersion: 1,
      patch: samplePatch,
      diffSummary: '',
      cardMessageId: 'msg_x',
    });
    const expired = svc.expirePending(1_000 + 24 * 60 * 60 * 1000 + 1);
    expect(expired).toBe(1);
    const row = getDb()
      .select()
      .from(operatorApprovals)
      .where(eq(operatorApprovals.id, approvalId))
      .all()[0];
    expect(row.status).toBe('expired');
  });
});
