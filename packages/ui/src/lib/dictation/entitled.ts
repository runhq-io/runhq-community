/**
 * The dictation engines that can run on a workspace, given the plan governing
 * it (its owner's — platform/purchases.ts). RunHQ's engines (ElevenLabs,
 * Deepgram, OpenAI) run on RunHQ AI and are billed to the owner: on a plan
 * without voice (RunHQ Free) they cannot run, whatever the workspace offers,
 * so a press uses a coder's engine (the owner's own sign-in) or the device's
 * own recognizer instead of failing at the relay. Shared by the web and the
 * RunHQ app, so both pick the same engine.
 */
import { DICTATION_CLOUD_ENGINES, type DictationEngines } from '@runhq/server-protocol';
import { capabilitiesOf, missingCapability } from '../../platform/purchases';
import type { EntitlementsAnswer } from '../../types/entitlements';

export function entitledDictationEngines(engines: DictationEngines, plan: EntitlementsAnswer | null | undefined): DictationEngines {
  if (!missingCapability(capabilitiesOf(plan), 'voice')) return engines;
  const entitled: DictationEngines = { ...engines };
  for (const engine of DICTATION_CLOUD_ENGINES) {
    if (engine in entitled) entitled[engine] = false;
  }
  return entitled;
}
