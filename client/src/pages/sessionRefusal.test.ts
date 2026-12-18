/**
 * The session-refusal policy: which refusal is terminal, which is retryable, and
 * how a lock-out is labelled — read from the body (409 now; 503 from an older
 * API). See sessionRefusal.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  busyOpLabelKey,
  isCreditSuspendedRefusal,
  isMachineMissingRefusal,
  isProvisioningRefusal,
  isQuarantineRefusal,
  isStartingRefusal,
} from './sessionRefusal';

describe('isQuarantineRefusal', () => {
  it('is true for a refusal flagged `quarantined` — the 409 now, an older API\'s 503', () => {
    expect(isQuarantineRefusal(409, { quarantined: true, code: 'quarantined' })).toBe(true);
    expect(isQuarantineRefusal(503, { quarantined: true })).toBe(true);
  });

  it('does not confuse the two RETRYABLE 503s for a quarantine', () => {
    expect(isQuarantineRefusal(503, { starting: true })).toBe(false);
    expect(isQuarantineRefusal(503, { error: 'Server is provisioning. Please try again shortly.' })).toBe(false);
  });

  it('keys off the flag, never the prose (which carries no forensic detail)', () => {
    // A message that merely says "quarantined" is not the contract.
    expect(isQuarantineRefusal(503, { error: 'This workspace is quarantined' })).toBe(false);
  });

  it('ignores a success and empty bodies', () => {
    expect(isQuarantineRefusal(200, { quarantined: true })).toBe(false);
    expect(isQuarantineRefusal(409, {})).toBe(false);
    expect(isQuarantineRefusal(409, null)).toBe(false);
  });
});

describe('isMachineMissingRefusal', () => {
  it('is true for a refusal flagged `machineMissing` — the 409 now, an older API\'s 503', () => {
    expect(isMachineMissingRefusal(409, { machineMissing: true, code: 'machine_missing' })).toBe(true);
    expect(isMachineMissingRefusal(503, { machineMissing: true, code: 'machine_missing' })).toBe(true);
  });

  // The regression this whole change exists for: a workspace's reaped
  // machine came back as `starting: true`, so the page polled it for three
  // minutes and then showed a generic timeout. A gone machine is terminal and
  // must never be mistaken for one of the retryable 503s.
  it('does not confuse the retryable refusals for a gone machine', () => {
    expect(isMachineMissingRefusal(409, { starting: true })).toBe(false);
    expect(isMachineMissingRefusal(409, { provisioning: true })).toBe(false);
    expect(isMachineMissingRefusal(503, { starting: true })).toBe(false);
    expect(isMachineMissingRefusal(503, { error: 'Server is provisioning. Please try again shortly.' })).toBe(false);
    expect(isMachineMissingRefusal(503, { quarantined: true })).toBe(false);
  });

  it('keys off the flag, never the prose', () => {
    expect(isMachineMissingRefusal(503, { error: 'machine not found' })).toBe(false);
  });

  it('ignores a success and empty bodies', () => {
    expect(isMachineMissingRefusal(200, { machineMissing: true })).toBe(false);
    expect(isMachineMissingRefusal(409, {})).toBe(false);
    expect(isMachineMissingRefusal(409, null)).toBe(false);
  });
});

describe('isStartingRefusal', () => {
  it('is true for a refusal flagged `starting` — cold boot or a held lock, 409 or an older 503', () => {
    expect(isStartingRefusal(409, { starting: true, code: 'starting' })).toBe(true);
    expect(isStartingRefusal(409, { starting: true, code: 'server_busy', busyOp: 'restart' })).toBe(true);
    expect(isStartingRefusal(503, { starting: true })).toBe(true);
  });

  it('is not a terminal refusal, a failed wake, or a success', () => {
    expect(isStartingRefusal(409, { quarantined: true })).toBe(false);
    expect(isStartingRefusal(409, { machineMissing: true })).toBe(false);
    expect(isStartingRefusal(500, { error: 'Failed to start machine', code: 'wake_failed' })).toBe(false);
    expect(isStartingRefusal(200, { starting: true })).toBe(false);
    expect(isStartingRefusal(409, null)).toBe(false);
  });
});

describe('isProvisioningRefusal', () => {
  it('is true for a refusal flagged `provisioning`', () => {
    expect(isProvisioningRefusal(409, { provisioning: true, code: 'provisioning', busyOp: 'host_migration' })).toBe(true);
  });

  it('reads an older API\'s 503 that says provisioning only in words', () => {
    expect(isProvisioningRefusal(503, { error: 'Server is provisioning. Please try again shortly.' })).toBe(true);
  });

  it('never reads the prose of anything but that older 503 — a lock-out 409 that mentions provisioning is not one', () => {
    expect(isProvisioningRefusal(409, { error: 'Another operation (reprovision) is provisioning this server', code: 'server_busy' })).toBe(false);
    expect(isProvisioningRefusal(409, { starting: true })).toBe(false);
    expect(isProvisioningRefusal(200, { provisioning: true })).toBe(false);
    expect(isProvisioningRefusal(409, null)).toBe(false);
  });
});

describe('isCreditSuspendedRefusal', () => {
  it('is true only for a 402 flagged `creditSuspended`', () => {
    expect(isCreditSuspendedRefusal(402, { creditSuspended: true, code: 'credit_suspended', graceEndedAt: '2026-09-10T12:00:00.000Z' })).toBe(true);
  });

  it('is NOT the other 402 this route emits (card required before provisioning)', () => {
    expect(isCreditSuspendedRefusal(402, { needsPayment: true } as never)).toBe(false);
    expect(isCreditSuspendedRefusal(402, { error: 'Payment method required before provisioning' })).toBe(false);
  });

  it('keys on the flag, never the prose or the code alone', () => {
    expect(isCreditSuspendedRefusal(402, { error: 'suspended because credit ran out' })).toBe(false);
    expect(isCreditSuspendedRefusal(402, { code: 'credit_suspended' })).toBe(false);
    expect(isCreditSuspendedRefusal(402, { creditSuspended: 'true' })).toBe(false);
  });

  it('ignores other statuses and empty bodies', () => {
    expect(isCreditSuspendedRefusal(503, { creditSuspended: true })).toBe(false);
    expect(isCreditSuspendedRefusal(402, {})).toBe(false);
    expect(isCreditSuspendedRefusal(402, null)).toBe(false);
  });
});

describe('busyOpLabelKey', () => {
  it('names the op holding the lock so the spinner can say "Restart in progress…"', () => {
    expect(busyOpLabelKey({ starting: true, code: 'server_busy', busyOp: 'restart' })).toBe('serverBusy_restart');
    expect(busyOpLabelKey({ starting: true, code: 'server_busy', busyOp: 'extend_volume' })).toBe('serverBusy_extend_volume');
    // The credit-grace sweep's lock kind is known here too.
    expect(busyOpLabelKey({ starting: true, code: 'server_busy', busyOp: 'credit_suspend' })).toBe('serverBusy_credit_suspend');
    // Every allow-listed kind MUST have copy (see serverConfig.json) — admitting
    // one without it is worse than the generic fallback, because the raw i18n
    // key reaches the screen.
    expect(busyOpLabelKey({ starting: true, code: 'server_busy', busyOp: 'image_reconcile' })).toBe('serverBusy_image_reconcile');
  });

  it('is null for a plain cold boot (a `starting` 503 with no lock-out)', () => {
    expect(busyOpLabelKey({ starting: true })).toBeNull();
    expect(busyOpLabelKey({ starting: true, code: 'server_busy' })).toBeNull();
    expect(busyOpLabelKey({ starting: true, code: 'server_busy', busyOp: null })).toBeNull();
  });

  // The value is interpolated into an i18n key, so it is an ALLOW-LIST: an
  // unknown kind degrades to the generic label rather than reaching `t()`.
  it('refuses any op it does not know', () => {
    expect(busyOpLabelKey({ code: 'server_busy', busyOp: 'not_a_kind' })).toBeNull();
    expect(busyOpLabelKey({ code: 'server_busy', busyOp: '<script>' })).toBeNull();
    expect(busyOpLabelKey({ code: 'server_busy', busyOp: 42 })).toBeNull();
  });
});
