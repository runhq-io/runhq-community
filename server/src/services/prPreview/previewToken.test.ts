// server/src/services/prPreview/previewToken.test.ts
import { describe, it, expect } from 'vitest';
import { signPreviewToken, verifyPreviewToken } from './previewToken.js';

const SECRET = 'shared-key-abc';
const JOB = 'job_abc123';
describe('preview token', () => {
  it('round-trips a valid, unexpired, port + job matched token', () => {
    const exp = 10_000;
    const tok = signPreviewToken(SECRET, 3101, exp, JOB);
    expect(verifyPreviewToken(SECRET, tok, 3101, 5_000, JOB)).toBe(true);
  });
  it('rejects an expired token', () => {
    const tok = signPreviewToken(SECRET, 3101, 1_000, JOB);
    expect(verifyPreviewToken(SECRET, tok, 3101, 5_000, JOB)).toBe(false);
  });
  it('rejects a wrong-port token', () => {
    const tok = signPreviewToken(SECRET, 3101, 10_000, JOB);
    expect(verifyPreviewToken(SECRET, tok, 3999, 5_000, JOB)).toBe(false);
  });
  it('rejects a token bound to a different job (port-recycling aliasing)', () => {
    const tok = signPreviewToken(SECRET, 3101, 10_000, JOB);
    // Same port + still unexpired, but the port now hosts a different job.
    expect(verifyPreviewToken(SECRET, tok, 3101, 5_000, 'job_other')).toBe(false);
  });
  it('fails closed when no job currently occupies the port (expectedJobId null)', () => {
    const tok = signPreviewToken(SECRET, 3101, 10_000, JOB);
    expect(verifyPreviewToken(SECRET, tok, 3101, 5_000, null)).toBe(false);
  });
  it('rejects a tampered/wrong-secret signature', () => {
    const tok = signPreviewToken(SECRET, 3101, 10_000, JOB);
    expect(verifyPreviewToken('other-secret', tok, 3101, 5_000, JOB)).toBe(false);
    expect(verifyPreviewToken(SECRET, tok.slice(0, -2) + 'xx', 3101, 5_000, JOB)).toBe(false);
  });
  it('rejects a forged jobId (signature covers the job segment)', () => {
    const tok = signPreviewToken(SECRET, 3101, 10_000, JOB);
    // Swap the job segment without re-signing → signature no longer matches.
    const parts = tok.split('.');
    const forged = `${parts[0]}.${parts[1]}.job_evil.${parts[3]}`;
    expect(verifyPreviewToken(SECRET, forged, 3101, 5_000, 'job_evil')).toBe(false);
  });
  it('rejects malformed tokens', () => {
    expect(verifyPreviewToken(SECRET, 'garbage', 3101, 5_000, JOB)).toBe(false);
    // Legacy 3-segment (port.exp.sig) tokens are no longer accepted.
    expect(verifyPreviewToken(SECRET, '3101.10000.deadbeef', 3101, 5_000, JOB)).toBe(false);
  });
});

describe('main occupant has no staff token', () => {
  const SECRET = 'shared-secret';

  it('refuses a token for a port whose occupant is the main checkout', () => {
    // jobIdForPort returns null for a main occupant. That must read as
    // "no staff token", not "unbound token" — preview ports recycle.
    const token = signPreviewToken(SECRET, 3000, Date.now() + 60_000, 'job_1');
    expect(verifyPreviewToken(SECRET, token, 3000, Date.now(), null)).toBe(false);
  });

  it('still accepts a token bound to the worktree job holding the port', () => {
    const token = signPreviewToken(SECRET, 3000, Date.now() + 60_000, 'job_1');
    expect(verifyPreviewToken(SECRET, token, 3000, Date.now(), 'job_1')).toBe(true);
  });
});
