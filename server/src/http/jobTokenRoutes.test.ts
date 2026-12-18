import { describe, it, expect } from 'vitest';
import { jobTokenRouteMatcher } from './jobTokenRoutes.js';
import type { RunhqCliCommand } from '../services/runhqCli.js';

const isJobTokenRoute = jobTokenRouteMatcher();

describe('the job-token routes of the shared CLI', () => {
  it('admits the runhq CLI routes', () => {
    for (const p of [
      '/api/jobs/j1/ready-for-review',
      '/api/jobs/j1/say',
      '/api/jobs/j1/milestone',
      // `runhq deploy` (routes/jobDeploy.ts)
      '/api/jobs/j1/deploy/environments',
      '/api/jobs/j1/deploy/environments/denv_abc',
      '/api/jobs/j1/deploy/environments/production%20-%20web',
      '/api/jobs/j1/deploy/history',
      // `runhq preview` (routes/jobPreview.ts)
      '/api/jobs/j1/preview/tabs',
      // `runhq audit` (routes/jobAudit.ts)
      '/api/jobs/j1/audit/report',
    ]) expect(isJobTokenRoute(p), p).toBe(true);
  });

  it('admits nothing else', () => {
    for (const p of [
      '/api/jobs/j1',
      '/api/jobs/j1/message',
      '/api/jobs/j1/say/extra',
      '/api/jobs/a/b/say',
      // An edition's command families are only there with the edition (ee: cloudCliCommands).
      '/api/jobs/j1/widget-post',
      '/api/jobs/j1/evolve/context',
      '/api/jobs/j1/analytics/sources',
      // No deploy trigger: a job never deploys.
      '/api/jobs/j1/deploy',
      '/api/jobs/j1/deploy/run',
      '/api/jobs/j1/deploy/environments/denv_abc/deploy',
      '/api/jobs/j1/deploy/environments/',
      // Only the tabs list: the job's own preview (start/stop) is a member's, not the CLI's.
      '/api/jobs/j1/preview',
      '/api/jobs/j1/preview/tabs/',
      '/api/jobs/j1/preview/tabs/t1',
    ]) expect(isJobTokenRoute(p), p).toBe(false);
  });

  it('admits an edition command\'s own routes, and refuses a command defined twice', () => {
    const extra: RunhqCliCommand = { name: 'extra', fn: 'extra', help: 'help-argument', prelude: [], lines: [], jobTokenRoutes: ['extra/[a-z]+'] };
    const withExtra = jobTokenRouteMatcher([extra]);
    expect(withExtra('/api/jobs/j1/extra/thing')).toBe(true);
    expect(withExtra('/api/jobs/j1/deploy/history')).toBe(true);
    expect(isJobTokenRoute('/api/jobs/j1/extra/thing')).toBe(false);
    expect(() => jobTokenRouteMatcher([{ ...extra, name: 'deploy' }])).toThrow(/defined twice/);
  });
});
