import { describe, expect, it } from 'vitest';
import {
  autoDeployReadiness,
  bundleLanding,
  DEFAULT_AUTO_DEPLOY_DELAY_MS,
  MAX_AUTO_DEPLOY_DELAY_MS,
  readAutoDeployConfig,
  readScheduledDeploy,
} from './autoDeploy.js';
import type { DeployEnvironment } from './index.js';

const HOUR = 60 * 60 * 1000;
const PROD: DeployEnvironment = { id: 'prod', name: 'production', branch: 'main', command: 'deploy', onDeploySuccess: 'none' };

describe('bundleLanding', () => {
  it('starts a deploy one delay after the first landing', () => {
    expect(bundleLanding(null, { environmentId: 'prod', at: 1000, branch: 'ticket-a' }, HOUR)).toEqual({
      environmentId: 'prod', dueAt: 1000 + HOUR, firstLandedAt: 1000, lastLandedAt: 1000, landings: 1, branches: ['ticket-a'],
    });
  });

  it('restarts the wait from each further landing and bundles it', () => {
    const first = bundleLanding(null, { environmentId: 'prod', at: 0, branch: 'a' }, HOUR);
    const second = bundleLanding(first, { environmentId: 'prod', at: HOUR / 2, branch: 'b' }, HOUR);
    expect(second).toEqual({
      environmentId: 'prod', dueAt: HOUR / 2 + HOUR, firstLandedAt: 0, lastLandedAt: HOUR / 2, landings: 2, branches: ['a', 'b'],
    });
  });

  it('counts a push (no branch) and a repeated branch without listing them twice', () => {
    let s = bundleLanding(null, { environmentId: 'prod', at: 0, branch: 'a' }, HOUR);
    s = bundleLanding(s, { environmentId: 'prod', at: 1, branch: null }, HOUR);
    s = bundleLanding(s, { environmentId: 'prod', at: 2, branch: 'a' }, HOUR);
    expect(s.landings).toBe(3);
    expect(s.branches).toEqual(['a']);
  });

  it('a landing restarts a deploy that was waiting for a running one', () => {
    const waiting = { ...bundleLanding(null, { environmentId: 'prod', at: 0 }, HOUR), waitingForRun: true };
    const next = bundleLanding(waiting, { environmentId: 'prod', at: 2 * HOUR }, HOUR);
    expect(next.waitingForRun).toBeUndefined();
    expect(next.dueAt).toBe(3 * HOUR);
    expect(next.landings).toBe(2);
  });

  it('replaces a deploy scheduled for another environment rather than merging into it', () => {
    const staging = bundleLanding(null, { environmentId: 'staging', at: 0, branch: 'a' }, HOUR);
    expect(bundleLanding(staging, { environmentId: 'prod', at: 5, branch: 'b' }, HOUR)).toMatchObject({
      environmentId: 'prod', landings: 1, branches: ['b'], firstLandedAt: 5,
    });
  });
});

describe('readAutoDeployConfig', () => {
  it('reads nothing as off with the one-hour default', () => {
    expect(readAutoDeployConfig(null)).toEqual({ enabled: false, environmentId: null, delayMs: DEFAULT_AUTO_DEPLOY_DELAY_MS });
  });

  it('keeps a zero wait and drops an out-of-range one', () => {
    expect(readAutoDeployConfig({ enabled: true, environmentId: 'prod', delayMs: 0 }).delayMs).toBe(0);
    expect(readAutoDeployConfig({ enabled: true, environmentId: 'prod', delayMs: MAX_AUTO_DEPLOY_DELAY_MS + 1 }).delayMs)
      .toBe(DEFAULT_AUTO_DEPLOY_DELAY_MS);
  });
});

describe('readScheduledDeploy', () => {
  it('reads back what was stored and refuses a malformed value', () => {
    const s = bundleLanding(null, { environmentId: 'prod', at: 0, branch: 'a' }, HOUR);
    expect(readScheduledDeploy(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(readScheduledDeploy({ environmentId: 'prod' })).toBeNull();
  });
});

describe('autoDeployReadiness', () => {
  const base = {
    autoDeploy: { enabled: true, environmentId: 'prod', delayMs: HOUR },
    deployConfig: { environments: [PROD] },
    github: {},
    baseBranch: 'main',
  };

  it('is ready when on, pointed at an environment with a command, deploying the branch work merges into', () => {
    expect(autoDeployReadiness(base)).toEqual({ state: 'ready', environment: PROD });
  });

  it('reads a blank environment Branch as the project base (deployEnvironmentBranch)', () => {
    const blank = { ...PROD, branch: '' };
    expect(autoDeployReadiness({ ...base, deployConfig: { environments: [blank] } })).toEqual({ state: 'ready', environment: blank });
  });

  it.each([
    ['off', { autoDeploy: { ...base.autoDeploy, enabled: false } }],
    ['no_environment', { autoDeploy: { ...base.autoDeploy, environmentId: null } }],
    ['environment_missing', { deployConfig: { environments: [] } }],
    ['no_command', { deployConfig: { environments: [{ ...PROD, command: '  ' }] } }],
    ['not_linked', { github: null }],
    ['branch_mismatch', { baseBranch: 'develop' }],
  ] as const)('says %s', (state, over) => {
    expect(autoDeployReadiness({ ...base, ...over }).state).toBe(state);
  });
});
