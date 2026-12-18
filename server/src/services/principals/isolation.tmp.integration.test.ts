/**
 * A private browser job's /tmp is its own: a file another workload leaves in the shared /tmp
 * is not there for it, and what it leaves there is not there for others. Root on Linux only (the shared fixture).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canRunIsolationFixture, createIsolationFixture, type IsolationFixture } from './isolationFixture.js';
import { jobPrincipal } from './Principal.js';

describe.skipIf(!canRunIsolationFixture)('isolation: a job’s /tmp', () => {
  let fx: IsolationFixture;
  const canary = path.join('/tmp', `runhq-shared-tmp-canary-${process.pid}`);

  beforeAll(async () => {
    fx = await createIsolationFixture();
    fs.writeFileSync(canary, 'shared');
  }, 120_000);

  afterAll(async () => {
    fs.rmSync(canary, { force: true });
    await fx?.close();
  });

  it('the self-check proves a private /tmp', async () => {
    const report = await fx.policy.runSelfCheck();
    const probe = report.probes.find((p) => p.name === 'private_tmp');
    expect(probe, JSON.stringify(report.probes)).toMatchObject({ ok: true });
    expect(report.level).toMatch(/^uid\+tmp/);
  }, 60_000);

  it('a job does not see the shared /tmp, and another job does not see its /tmp', async () => {
    const a = jobPrincipal('tmpjoba');
    const b = jobPrincipal('tmpjobb');
    const inA = await fx.runAs(a, `[ -e ${canary} ] && echo canary=seen || echo canary=hidden; echo secret > /tmp/a-was-here && echo wrote`);
    expect(inA.stdout, inA.stderr).toContain('wrote');
    expect(inA.stdout).toContain('canary=hidden');
    const inB = await fx.runAs(b, `[ -e /tmp/a-was-here ] && echo a=seen || echo a=hidden`);
    expect(inB.stdout, inB.stderr).toContain('a=hidden');
    expect(fs.existsSync('/tmp/a-was-here')).toBe(false);
  }, 60_000);
});
