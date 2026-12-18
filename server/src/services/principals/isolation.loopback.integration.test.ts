/**
 * The relay, end to end through the isolation policy (root, real uids, nftables): another
 * job, launched as jobs are, connects to a port a private job (launched as jobs are) listens on, and would relay it to
 * anyone. The policy protects a private job's uid before it launches, and its self-check proves the guard live. The
 * guard's table is this test's own (never the machine's), removed afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { canRunIsolationFixture, createIsolationFixture, type IsolationFixture } from './isolationFixture.js';
import { LoopbackGuard, findNft } from './LoopbackGuard.js';
import { jobPrincipal } from './Principal.js';

const guard = new LoopbackGuard({ table: `runhq_loopback_fx_${process.pid}` });

describe.skipIf(!canRunIsolationFixture || !findNft())('isolation: a private job’s loopback ports', () => {
  let fx: IsolationFixture;

  beforeAll(async () => {
    fx = await createIsolationFixture({ over: { loopbackGuard: guard } });
    fx.policy.activate();
  }, 60_000);

  afterAll(async () => {
    guard.remove();
    await fx?.close();
  });

  it('no other job reads what a private job serves on loopback; the job itself does', async () => {
    fx.privateJobs.add('job_lb_private');
    const tree = (await fx.policy.startPrivateJob({ jobId: 'job_lb_private', projectId: null, branch: 'lb' })).tree;
    const port = 40_000 + (process.pid % 20_000);
    const node = JSON.stringify(process.execPath);
    // The private job's dev server (as the job, in its launch), up for a few seconds.
    const serving = fx.runAs(jobPrincipal('job_lb_private'),
      `${node} -e "require('net').createServer(c=>c.end('private-page')).listen(${port},'127.0.0.1');setTimeout(()=>process.exit(0),6000)"`, { cwd: tree });
    await new Promise((r) => setTimeout(r, 800));
    const read = `${node} -e "const s=require('net').connect(${port},'127.0.0.1');let d='';s.on('data',x=>d+=x);s.on('end',()=>{console.log('GOT:'+d);process.exit(0)});s.on('error',e=>{console.log('ERR:'+e.code);process.exit(0)});setTimeout(()=>{console.log('NOTHING');process.exit(0)},1500)"`;
    const other = await fx.runAs(jobPrincipal('job_lb_relay'), read);
    expect(other.stdout).not.toContain('private-page');
    const own = await fx.runAs(jobPrincipal('job_lb_private'), read, { cwd: tree });
    expect(own.stdout).toContain('GOT:private-page');
    await serving;
  }, 30_000);

  it('the self-check proves the guard live, and withholds browser jobs once it is gone', async () => {
    const ok = await fx.policy.runSelfCheck();
    expect(ok.probes.find((p) => p.name === 'loopback guard')).toMatchObject({ ok: true, required: true });
    // Someone with root flushes it (not the guard's own remove): the next self-check must notice.
    spawnSync(findNft()!, ['delete', 'table', 'inet', `runhq_loopback_fx_${process.pid}`]);
    const broken = await fx.policy.runSelfCheck();
    expect(broken.probes.find((p) => p.name === 'loopback guard')).toMatchObject({ ok: false });
    expect(broken.available).toBe(false);
  }, 60_000);
});
