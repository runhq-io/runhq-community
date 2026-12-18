import { describe, expect, it } from 'vitest';
import { undeployedMergeBranch } from './deployEnvironment.js';

const production = { name: 'production', branch: 'main' };
const homepage = { name: 'homepage', branch: 'main' };

describe('undeployedMergeBranch', () => {
  it('names the environments and what they ship when none ships the merge branch', () => {
    // PRs go to the repo default `develop`; both environments ship `main`.
    expect(undeployedMergeBranch([production, homepage], { baseBranch: 'develop' }, 'develop'))
      .toEqual({ environments: ['production', 'homepage'], branches: ['main'] });
  });

  it('is null when any environment ships the merge branch', () => {
    expect(undeployedMergeBranch([production, { name: 'staging', branch: 'develop' }], null, 'develop')).toBeNull();
    expect(undeployedMergeBranch([production], null, 'main')).toBeNull();
  });

  it('reads a blank environment Branch as the project base', () => {
    expect(undeployedMergeBranch([{ name: 'production', branch: '' }], { baseBranch: 'develop' }, 'develop')).toBeNull();
    expect(undeployedMergeBranch([{ name: 'production', branch: ' ' }], { baseBranch: 'main' }, 'develop'))
      .toEqual({ environments: ['production'], branches: ['main'] });
  });

  it('is null without environments, a merge branch, or a knowable environment branch', () => {
    expect(undeployedMergeBranch([], null, 'develop')).toBeNull();
    expect(undeployedMergeBranch([production], null, null)).toBeNull();
    expect(undeployedMergeBranch([production], null, '')).toBeNull();
    expect(undeployedMergeBranch([{ name: 'production', branch: '' }], null, 'develop')).toBeNull();
  });
});
