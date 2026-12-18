import { describe, it, expect } from 'vitest';
import { deriveSharedKey, signPayload, verifySignature, isWithinReplayWindow, REPLAY_WINDOW_MS } from './hmac.js';

const SECRET = 'test-shared-secret';

describe('signPayload + verifySignature', () => {
  it('round-trips a JSON payload', () => {
    const body = '{"a":1}';
    const ts = '2026-05-04T00:00:00Z';
    const sig = signPayload(SECRET, ts, body);
    expect(verifySignature(SECRET, ts, body, sig)).toBe(true);
  });
  it('signature has sha256= prefix and hex digest', () => {
    const sig = signPayload(SECRET, 'now', 'body');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
  it('rejects tampered body', () => {
    const ts = '2026-05-04T00:00:00Z';
    const sig = signPayload(SECRET, ts, '{"a":1}');
    expect(verifySignature(SECRET, ts, '{"a":2}', sig)).toBe(false);
  });
  it('rejects tampered timestamp', () => {
    const sig = signPayload(SECRET, 'now', 'body');
    expect(verifySignature(SECRET, 'later', 'body', sig)).toBe(false);
  });
  it('rejects wrong secret', () => {
    const sig = signPayload(SECRET, 'now', 'body');
    expect(verifySignature('different-secret', 'now', 'body', sig)).toBe(false);
  });
  it('rejects empty signature', () => {
    expect(verifySignature(SECRET, 'now', 'body', '')).toBe(false);
  });
  it('rejects malformed signature without throwing', () => {
    expect(verifySignature(SECRET, 'now', 'body', 'sha256=not-hex')).toBe(false);
    expect(verifySignature(SECRET, 'now', 'body', 'plain-no-prefix')).toBe(false);
  });
  it('rejects length-mismatched signature without throwing', () => {
    const sig = signPayload(SECRET, 'now', 'body');
    expect(verifySignature(SECRET, 'now', 'body', sig.slice(0, -1))).toBe(false);
    expect(verifySignature(SECRET, 'now', 'body', sig + 'x')).toBe(false);
  });
});

describe('deriveSharedKey', () => {
  it('returns 64-char hex SHA256 digest', () => {
    const key = deriveSharedKey('my-server-token');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input', () => {
    expect(deriveSharedKey('x')).toBe(deriveSharedKey('x'));
  });

  it('differs for different inputs', () => {
    expect(deriveSharedKey('x')).not.toBe(deriveSharedKey('y'));
  });

  it('produces a key compatible with signPayload/verifySignature round-trip', () => {
    const SERVER_TOKEN = 'my-server-token';
    const sharedKey = deriveSharedKey(SERVER_TOKEN);
    const ts = '2026-05-04T00:00:00Z';
    const body = '{"a":1}';
    const sig = signPayload(sharedKey, ts, body);
    expect(verifySignature(sharedKey, ts, body, sig)).toBe(true);
  });
});

describe('isWithinReplayWindow', () => {
  it('exposes REPLAY_WINDOW_MS = 5 minutes', () => {
    expect(REPLAY_WINDOW_MS).toBe(5 * 60 * 1000);
  });
  it('accepts a fresh timestamp', () => {
    const now = Date.now();
    expect(isWithinReplayWindow(new Date(now).toISOString(), now)).toBe(true);
  });
  it('rejects timestamps older than window', () => {
    const now = Date.now();
    const old = new Date(now - REPLAY_WINDOW_MS - 1).toISOString();
    expect(isWithinReplayWindow(old, now)).toBe(false);
  });
  it('rejects timestamps in the future beyond window', () => {
    const now = Date.now();
    const future = new Date(now + REPLAY_WINDOW_MS + 1).toISOString();
    expect(isWithinReplayWindow(future, now)).toBe(false);
  });
  it('accepts timestamps within window in either direction', () => {
    const now = Date.now();
    expect(isWithinReplayWindow(new Date(now - REPLAY_WINDOW_MS + 1000).toISOString(), now)).toBe(true);
    expect(isWithinReplayWindow(new Date(now + REPLAY_WINDOW_MS - 1000).toISOString(), now)).toBe(true);
  });
  it('rejects malformed timestamps', () => {
    expect(isWithinReplayWindow('not a date')).toBe(false);
    expect(isWithinReplayWindow('')).toBe(false);
  });
});
