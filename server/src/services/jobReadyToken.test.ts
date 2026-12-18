import { describe, expect, it } from 'vitest';
import {
  createJobReadyEnv,
  createJobReadyToken,
  resolveJobReadyTokenSecret,
  verifyJobReadyToken,
} from './jobReadyToken.js';

describe('jobReadyToken', () => {
  it('creates and verifies scoped per-job tokens', () => {
    const token = createJobReadyToken('job_1', 'secret');
    expect(verifyJobReadyToken('job_1', token, 'secret')).toBe(true);
    expect(verifyJobReadyToken('job_2', token, 'secret')).toBe(false);
    expect(verifyJobReadyToken('job_1', token, 'other-secret')).toBe(false);
  });

  it('exposes terminal env for the ready-for-review helper', () => {
    const env = createJobReadyEnv('job_1', 'secret');
    expect(env.RUNHQ_JOB_ID).toBe('job_1');
    expect(verifyJobReadyToken('job_1', env.RUNHQ_READY_TOKEN, 'secret')).toBe(true);
  });

  it('prefers the credential secret when resolving a signing secret', () => {
    expect(resolveJobReadyTokenSecret({
      gitCredentialSecret: 'git-secret',
      serverToken: 'server-token',
      staticToken: 'static-token',
      serverId: 'ws',
    })).toBe('git-secret');
  });
});

describe('jobReadyToken without a secret', () => {
  it('never signs with the server id (it is public): nothing is issued and nothing verifies', () => {
    const secret = resolveJobReadyTokenSecret({ gitCredentialSecret: null, serverToken: null, staticToken: null, serverId: 'ws_public' });
    expect(secret).toBeNull();
    // A token anyone could compute from the public server id must not be accepted.
    const forged = createJobReadyToken('job_1', 'ws_public');
    expect(verifyJobReadyToken('job_1', forged, secret)).toBe(false);
    const env = createJobReadyEnv('job_1', secret);
    expect(env.RUNHQ_JOB_ID).toBe('job_1');
    expect(env.RUNHQ_READY_TOKEN).toBeUndefined();
  });
});
