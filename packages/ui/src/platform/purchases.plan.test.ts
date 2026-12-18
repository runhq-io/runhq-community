import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerAiStatus } from '@runhq/server-protocol';
import type { EntitlementsAnswer, PlanEntitlements, WorkspaceEntitlementsAnswer } from '../types/entitlements';

const macAppStore = vi.hoisted(() => ({ build: false }));
vi.mock('./macAppStore', () => ({ isMacAppStoreBuild: () => macAppStore.build }));

import {
  capabilitiesOf,
  isPlanRefusalCode,
  maySignInCoders,
  missingCapability,
  serverAiBlocker,
  teamIsFull,
  upgradeOffer,
  upgradeOfferForRefusal,
  workspaceCapabilitiesOf,
} from './purchases';

const FREE: PlanEntitlements = { cloudServers: false, computers: true, maxComputerWorkspaces: 3, maxMembers: 5, widget: 'none', hostedAi: false, paidModules: false, publicPorts: false };
const PRO: PlanEntitlements = { cloudServers: true, computers: true, maxComputerWorkspaces: 10, maxMembers: null, widget: 'public', hostedAi: true, paidModules: true, publicPorts: true };

const plan = (entitlements: PlanEntitlements, over: Partial<EntitlementsAnswer> = {}): EntitlementsAnswer => ({
  planId: entitlements === FREE ? 'free' : 'pro', planName: entitlements === FREE ? 'Free' : 'Pro', unlimited: false, entitlements, ...over,
});
const workspace = (entitlements: PlanEntitlements, isOwner: boolean, teamSize = 1): WorkspaceEntitlementsAnswer => ({ ...plan(entitlements), serverId: 's1', isOwner, teamSize });
const ai = (over: Partial<ServerAiStatus>): ServerAiStatus => ({ provider: 'claude-code', hostedAi: false, coderSignInOwnerOnly: true, ...over });

afterEach(() => {
  macAppStore.build = false;
});

describe('capabilitiesOf', () => {
  it('is unknown until the plan is', () => {
    expect(capabilitiesOf(undefined)).toBeNull();
    expect(capabilitiesOf(null)).toBeNull();
    expect(missingCapability(null, 'cloudServers')).toBe(false);
  });

  it('Free: computers and a team, nothing on RunHQ', () => {
    const caps = capabilitiesOf(plan(FREE))!;
    for (const has of ['purchases', 'computers', 'team', 'serverAi'] as const) expect(caps.has(has)).toBe(true);
    for (const lacks of ['cloudServers', 'widget', 'publicWidget', 'voice', 'hostedAi', 'paidModules', 'publicPorts'] as const) {
      expect(missingCapability(caps, lacks)).toBe(true);
    }
  });

  it('a plan for one person has no team', () => {
    expect(capabilitiesOf(plan({ ...PRO, maxMembers: 1 }))!.has('team')).toBe(false);
  });

  it('unlimited (staff, a cost-free provider) has everything', () => {
    const caps = capabilitiesOf(plan(FREE, { unlimited: true }))!;
    expect(caps.has('cloudServers')).toBe(true);
    expect(caps.has('publicPorts')).toBe(true);
  });

  it('the Mac App Store build sells nothing', () => {
    macAppStore.build = true;
    expect(capabilitiesOf(plan(PRO))!.has('purchases')).toBe(false);
  });

  it('a workspace with no AI provider drops serverAi', () => {
    expect(capabilitiesOf(plan(PRO), workspaceCapabilitiesOf(ai({ provider: null })))!.has('serverAi')).toBe(false);
    expect(capabilitiesOf(plan(PRO), workspaceCapabilitiesOf(ai({})))!.has('serverAi')).toBe(true);
    // A server that predates serverAi reports nothing: keep serverAi.
    expect(workspaceCapabilitiesOf(undefined)).toBeUndefined();
    expect(capabilitiesOf(plan(PRO), workspaceCapabilitiesOf(undefined))!.has('serverAi')).toBe(true);
  });
});

describe('upgradeOffer', () => {
  it('nothing while unknown or not missing', () => {
    expect(upgradeOffer(undefined, 'cloudServers')).toBeNull();
    expect(upgradeOffer(plan(PRO), 'cloudServers')).toBeNull();
  });

  it('your own plan: Choose a plan', () => {
    expect(upgradeOffer(plan(FREE), 'cloudServers')).toBe('choose-plan');
    expect(upgradeOffer(workspace(FREE, true), 'publicPorts')).toBe('choose-plan');
  });

  it("the owner's plan: said, with nothing to press", () => {
    expect(upgradeOffer(workspace(FREE, false), 'voice')).toBe('owner');
    expect(upgradeOfferForRefusal(false)).toBe('owner');
  });

  it('the Mac App Store build: said, nothing to buy', () => {
    macAppStore.build = true;
    expect(upgradeOffer(plan(FREE), 'cloudServers')).toBe('no-purchase');
    expect(upgradeOfferForRefusal(true)).toBe('no-purchase');
  });
});

describe('teamIsFull', () => {
  it('full at maxMembers, never for no limit or unlimited', () => {
    expect(teamIsFull(workspace(FREE, true, 4))).toBe(false);
    expect(teamIsFull(workspace(FREE, true, 5))).toBe(true);
    expect(teamIsFull(workspace(PRO, true, 50))).toBe(false);
    expect(teamIsFull({ ...workspace(FREE, true, 9), unlimited: true })).toBe(false);
    expect(teamIsFull(undefined)).toBe(false);
  });
});

describe('plan refusal codes', () => {
  it('knows the BE codes', () => {
    for (const code of ['plan_required', 'plan_has_no_team', 'server_limit', 'plan_tier']) expect(isPlanRefusalCode(code)).toBe(true);
    expect(isPlanRefusalCode('stale_write')).toBe(false);
    expect(isPlanRefusalCode(undefined)).toBe(false);
  });
});

describe('server AI', () => {
  it('blocks on sign-in only when the server has no provider', () => {
    expect(serverAiBlocker(ai({ provider: null }))).toBe('sign-in');
    expect(serverAiBlocker(ai({ provider: 'codex' }))).toBeNull();
    expect(serverAiBlocker(null)).toBeNull();
  });

  it('only the owner signs coders in where the server says so', () => {
    expect(maySignInCoders(ai({ coderSignInOwnerOnly: true }), false)).toBe(false);
    expect(maySignInCoders(ai({ coderSignInOwnerOnly: true }), true)).toBe(true);
    expect(maySignInCoders(ai({ coderSignInOwnerOnly: false }), false)).toBe(true);
    expect(maySignInCoders(null, false)).toBe(true);
  });
});
