import { describe, expect, it } from 'vitest';
import type { DictationEngines } from '@runhq/server-protocol';
import type { EntitlementsAnswer, PlanEntitlements } from '../../types/entitlements';
import { entitledDictationEngines } from './entitled';

const ent = (hostedAi: boolean): PlanEntitlements => ({ cloudServers: hostedAi, computers: true, maxComputerWorkspaces: 3, maxMembers: 5, widget: 'none', hostedAi, paidModules: false, publicPorts: false });
const plan = (hostedAi: boolean, unlimited = false): EntitlementsAnswer => ({ planId: hostedAi ? 'pro' : 'free', planName: hostedAi ? 'Pro' : 'Free', unlimited, entitlements: ent(hostedAi) });
const offered: DictationEngines = { claude: true, codex: false, elevenlabs: true, deepgram: true, openai: true, chosen: 'auto' };

describe('entitledDictationEngines', () => {
  it("turns RunHQ's engines off on a plan without voice, keeping the coders'", () => {
    expect(entitledDictationEngines(offered, plan(false))).toEqual({ claude: true, codex: false, elevenlabs: false, deepgram: false, openai: false, chosen: 'auto' });
  });

  it('leaves them on a plan with voice, for unlimited, and while the plan is unknown', () => {
    expect(entitledDictationEngines(offered, plan(true))).toBe(offered);
    expect(entitledDictationEngines(offered, plan(false, true))).toBe(offered);
    expect(entitledDictationEngines(offered, undefined)).toBe(offered);
    expect(entitledDictationEngines(offered, null)).toBe(offered);
  });

  it('never adds an engine the workspace did not offer', () => {
    expect(entitledDictationEngines({ claude: true, codex: true }, plan(false))).toEqual({ claude: true, codex: true });
  });
});
