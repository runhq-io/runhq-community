import { describe, it, expect } from 'vitest';
import {
  isRetryableConnectError,
  shouldRideOutConnectFailure,
  shouldRideOutConnectStall,
} from './connectRetry';

describe('isRetryableConnectError', () => {
  it('treats the Fly edge-proxy "no good candidate" routing failure as transient', () => {
    // The exact error a workspace machine's restart/cold-boot window produces.
    expect(
      isRetryableConnectError(
        'could not find a good candidate within 10 attempts at load balancing',
      ),
    ).toBe(true);
    expect(isRetryableConnectError('no candidate available')).toBe(true);
  });

  it('treats connection/timeout/boot-time auth failures as transient', () => {
    expect(isRetryableConnectError('Connection error')).toBe(true);
    expect(isRetryableConnectError('Auth timeout after 30000ms')).toBe(true);
    expect(isRetryableConnectError('request timed out')).toBe(true);
    expect(isRetryableConnectError('Token not valid')).toBe(true);
    expect(isRetryableConnectError('not valid for this server')).toBe(true);
    expect(isRetryableConnectError('fetch failed')).toBe(true);
    expect(isRetryableConnectError('socket hang up')).toBe(true);
    expect(isRetryableConnectError('HTTP 503')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isRetryableConnectError('COULD NOT FIND A GOOD CANDIDATE')).toBe(true);
    expect(isRetryableConnectError('CONNECTION ERROR')).toBe(true);
  });

  it('treats permanent failures as NOT transient', () => {
    expect(isRetryableConnectError('Forbidden')).toBe(false);
    expect(isRetryableConnectError('Server not found')).toBe(false);
    expect(isRetryableConnectError('Unauthorized')).toBe(false);
    expect(isRetryableConnectError('Invalid token signature')).toBe(false);
  });

  it('handles missing/empty messages safely', () => {
    expect(isRetryableConnectError(null)).toBe(false);
    expect(isRetryableConnectError(undefined)).toBe(false);
    expect(isRetryableConnectError('')).toBe(false);
  });
});

describe('shouldRideOutConnectFailure', () => {
  const base = { isAbort: false, message: 'Connection error', deadlineExceeded: false };

  it('rides out a transient failure within the deadline', () => {
    expect(shouldRideOutConnectFailure(base)).toBe(true);
  });

  it('never rides out an abort (navigation/teardown or session-fetch abort)', () => {
    expect(shouldRideOutConnectFailure({ ...base, isAbort: true })).toBe(false);
  });

  it('stops riding once the deadline has elapsed', () => {
    expect(shouldRideOutConnectFailure({ ...base, deadlineExceeded: true })).toBe(false);
  });

  it('does not ride out a permanent failure', () => {
    expect(shouldRideOutConnectFailure({ ...base, message: 'Forbidden' })).toBe(false);
  });
});

describe('shouldRideOutConnectStall', () => {
  it('rides out a stall only when the machine was flagged unresponsive and within deadline', () => {
    expect(
      shouldRideOutConnectStall({ machineUnresponsive: true, deadlineExceeded: false }),
    ).toBe(true);
  });

  it('does not ride out a stall on a machine that probed healthy', () => {
    expect(
      shouldRideOutConnectStall({ machineUnresponsive: false, deadlineExceeded: false }),
    ).toBe(false);
  });

  it('stops riding a stall once the deadline has elapsed', () => {
    expect(
      shouldRideOutConnectStall({ machineUnresponsive: true, deadlineExceeded: true }),
    ).toBe(false);
  });
});
