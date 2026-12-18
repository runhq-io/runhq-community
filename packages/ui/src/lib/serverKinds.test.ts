import { describe, expect, it } from 'vitest';
import { isByodServer, isUserFacingServer } from './serverKinds';

describe('serverKinds', () => {
  it('lists workspaces RunHQ runs and workspaces on the user\'s own machine', () => {
    expect(isUserFacingServer({ deploymentType: 'remote' })).toBe(true);
    expect(isUserFacingServer({ deploymentType: 'byod' })).toBe(true);
  });

  it('keeps legacy self-registered servers out of the app', () => {
    expect(isUserFacingServer({ deploymentType: 'local' })).toBe(false);
    expect(isUserFacingServer({ deploymentType: null })).toBe(false);
    expect(isUserFacingServer({})).toBe(false);
  });

  it('knows a workspace on the user\'s own machine', () => {
    expect(isByodServer({ deploymentType: 'byod' })).toBe(true);
    expect(isByodServer({ deploymentType: 'remote' })).toBe(false);
    expect(isByodServer(null)).toBe(false);
  });
});
