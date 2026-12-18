import { describe, it, expect } from 'vitest';
import { createCoderJobEnv, gitIdentityEnv } from './coderJobEnv.js';

describe('coder job env', () => {
  const identities: Record<string, { name: string; email: string }> = { u1: { name: 'dana', email: 'dana@example.com' } };
  const env = createCoderJobEnv({
    jobReadyEnv: (jobId) => ({ RUNHQ_JOB_ID: jobId, RUNHQ_READY_TOKEN: `tok-${jobId}` }),
    hooksPort: 61987,
    jobOwnerUserId: (jobId) => (jobId === 'job_owned' ? 'u1' : jobId === 'job_stranger' ? 'u9' : null),
    resolveGitIdentity: (userId) => identities[userId] ?? null,
  });

  it('a chat-owned coder commits as its job owner, committed by the agent', () => {
    // Before: only the job's TERMINAL got an author; a job driven from the
    // Formatted view (or a Codex chat coder) hit "Author identity unknown".
    expect(env('job_owned')).toEqual({
      RUNHQ_JOB_ID: 'job_owned',
      RUNHQ_READY_TOKEN: 'tok-job_owned',
      RUNHQ_HOOKS_PORT: '61987',
      GIT_AUTHOR_NAME: 'dana',
      GIT_AUTHOR_EMAIL: 'dana@example.com',
      GIT_COMMITTER_NAME: 'Claude',
      GIT_COMMITTER_EMAIL: 'noreply@anthropic.com',
    });
  });

  it('an owner who does not resolve (or no owner) sets no identity — the checkout\'s own config stays in charge', () => {
    for (const jobId of ['job_stranger', 'job_unowned']) {
      const e = env(jobId);
      expect(e.RUNHQ_JOB_ID).toBe(jobId);
      expect(Object.keys(e).filter((k) => k.startsWith('GIT_'))).toEqual([]);
    }
  });

  it('gitIdentityEnv is the one definition the terminal uses too', () => {
    expect(gitIdentityEnv(null)).toEqual({});
    expect(gitIdentityEnv({ name: 'A', email: 'a@x' })).toMatchObject({ GIT_AUTHOR_NAME: 'A', GIT_COMMITTER_NAME: 'Claude' });
  });
});
