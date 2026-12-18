import { describe, it, expect } from 'vitest';
import {
  DEPLOY_SUCCESS_ACTIONS,
  closesFinishedJobs,
  normalizeDeploySuccessAction,
  promotesTasks,
  type DeploySuccessAction,
} from './index';

describe('normalizeDeploySuccessAction', () => {
  it('passes through every recognized action', () => {
    for (const action of DEPLOY_SUCCESS_ACTIONS) {
      expect(normalizeDeploySuccessAction({ onDeploySuccess: action })).toBe(action);
    }
  });

  it('reads a legacy `autoUpdateStatus: true` as promote_and_close', () => {
    // The boolean it replaced bundled both promoting tasks and closing jobs.
    expect(normalizeDeploySuccessAction({ autoUpdateStatus: true })).toBe('promote_and_close');
  });

  it('reads a legacy `autoUpdateStatus: false` as none', () => {
    expect(normalizeDeploySuccessAction({ autoUpdateStatus: false })).toBe('none');
  });

  it('prefers onDeploySuccess over a contradicting legacy boolean', () => {
    // A migrated record may still carry the old key; the new field wins.
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 'promote', autoUpdateStatus: true })).toBe('promote');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 'none', autoUpdateStatus: true })).toBe('none');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 'promote_and_close', autoUpdateStatus: false })).toBe('promote_and_close');
  });

  it('falls back to the inert `none` for absent, null, and junk input', () => {
    expect(normalizeDeploySuccessAction({})).toBe('none');
    expect(normalizeDeploySuccessAction(null)).toBe('none');
    expect(normalizeDeploySuccessAction(undefined)).toBe('none');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 'PROMOTE' })).toBe('none');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 'promote-and-close' })).toBe('none');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: true })).toBe('none');
    expect(normalizeDeploySuccessAction({ onDeploySuccess: 1 })).toBe('none');
  });

  it('ignores a truthy-but-not-true legacy value', () => {
    expect(normalizeDeploySuccessAction({ autoUpdateStatus: 'yes' })).toBe('none');
    expect(normalizeDeploySuccessAction({ autoUpdateStatus: 1 })).toBe('none');
  });
});

describe('promotesTasks / closesFinishedJobs', () => {
  const cases: Array<[DeploySuccessAction, boolean, boolean]> = [
    ['none', false, false],
    ['promote', true, false],
    ['promote_and_close', true, true],
  ];

  it.each(cases)('%s → promotes=%s closes=%s', (onDeploySuccess, promotes, closes) => {
    expect(promotesTasks({ onDeploySuccess })).toBe(promotes);
    expect(closesFinishedJobs({ onDeploySuccess })).toBe(closes);
  });

  it('closing implies promoting for every action', () => {
    for (const action of DEPLOY_SUCCESS_ACTIONS) {
      const env = { onDeploySuccess: action };
      if (closesFinishedJobs(env)) expect(promotesTasks(env)).toBe(true);
    }
  });

  it('applies the legacy reading to both predicates', () => {
    expect(promotesTasks({ autoUpdateStatus: true })).toBe(true);
    expect(closesFinishedJobs({ autoUpdateStatus: true })).toBe(true);
    expect(promotesTasks({ autoUpdateStatus: false })).toBe(false);
    expect(closesFinishedJobs({ autoUpdateStatus: false })).toBe(false);
  });
});
