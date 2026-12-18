import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The secret a job's ready token (RUNHQ_READY_TOKEN, the job's proof of itself to its own `/api/jobs/:id/*` routes)
 * is signed with: the workspace's git credential secret (random, `<dataDir>/.runhq-cred-token`), else the server
 * token, else the static auth token. Null when none is configured — never the server id, which is public (it is in
 * every URL and token): a token signed with it is one anyone can compute. Without a secret no ready token is issued
 * and none verifies (fail closed; see `reportMissingJobReadySecret`).
 */
export function resolveJobReadyTokenSecret(input: {
  gitCredentialSecret?: string | null;
  serverToken?: string | null;
  staticToken?: string | null;
  /** Accepted for the callers' convenience and deliberately ignored: it is not a secret. */
  serverId?: string;
}): string | null {
  return input.gitCredentialSecret || input.serverToken || input.staticToken || null;
}

/** Says, once at startup, that jobs cannot prove themselves on this server and why. */
export function reportMissingJobReadySecret(secret: string | null, log: (message: string) => void = console.error): void {
  if (secret) return;
  log(
    '[jobs] No secret to sign job tokens with (no <dataDir>/.runhq-cred-token, SERVER_TOKEN or static token): jobs get no '
    + 'RUNHQ_READY_TOKEN and every job-token route refuses (ready-for-review, say, the browser CLI). Fix the data dir '
    + 'or configure SERVER_TOKEN and restart.',
  );
}

export function createJobReadyToken(jobId: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`ready-for-review:${jobId}`)
    .digest('hex');
}

export function verifyJobReadyToken(jobId: string, token: unknown, secret: string | null | undefined): boolean {
  if (!secret || typeof token !== 'string' || token.length === 0) return false;
  const expected = createJobReadyToken(jobId, secret);
  const providedBuffer = Buffer.from(token, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/** A job shell's identity: its id, and its ready token when this server has a secret to sign one with. */
export function createJobReadyEnv(jobId: string, secret: string | null): Record<string, string> {
  return {
    RUNHQ_JOB_ID: jobId,
    ...(secret ? { RUNHQ_READY_TOKEN: createJobReadyToken(jobId, secret) } : {}),
  };
}
