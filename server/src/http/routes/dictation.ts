import { isDictationChoice } from '@runhq/server-protocol';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { normalizeDictationLanguage } from '../../services/dictation/DictationService.js';
import { mayDictateWithCoders } from '../../services/dictation/access.js';

/** A browser's SDP offer is a few KB; far beyond that is not one. */
const MAX_OFFER_BYTES = 64 * 1024;

/**
 * Dictation on the coders' speech engines (services/dictation), for whoever
 * may use the coders (see `mayDictateWithCoders`); to anyone else no coder
 * engine is offered, and their fields dictate on the browser's recognizer.
 * The Claude engine's audio goes over `/dictation/claude`
 * (ws/dictationSocket.ts), under the same rule.
 *
 * The engines on RunHQ's keys (ee/services/dictation/CloudDictation.ts) spend the
 * owner's credit, so they go to the same people. The engine a person chose is
 * theirs; the identity comes from the session, never from the request.
 */

/** The choice's key in the person's UI preferences. */
export const DICTATION_CHOICE_PREFERENCE = 'dictationEngine';

export function createDictationRoutes(deps: Pick<RouteDeps, 'config' | 'roleService' | 'dictationService' | 'cloudDictation' | 'userUiPreferencesService'>): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const allowed = (c: { get(key: 'userId'): string | null; get(key: 'isOwner'): boolean }) =>
    mayDictateWithCoders(deps.config, deps.roleService, { userId: c.get('userId'), isOwner: c.get('isOwner') });

  /**
   * Which engines this person may dictate with, their prices, and which they
   * chose. Gets the coders ready: a field is about to use one.
   */
  api.get('/dictation/engines', async (c) => {
    const service = deps.dictationService;
    const may = allowed(c);
    if (may) service?.warm();
    const coders = may && service ? service.engines() : { claude: false, codex: false };
    const prices = may ? (await deps.cloudDictation?.prices()) ?? {} : {};
    const stored = deps.userUiPreferencesService?.get(deps.config.serverId, c.get('userId') ?? 'local', DICTATION_CHOICE_PREFERENCE);
    return c.json({
      success: true,
      engines: { ...coders, elevenlabs: prices.elevenlabs !== undefined, deepgram: prices.deepgram !== undefined, openai: prices.openai !== undefined },
      chosen: isDictationChoice(stored) ? stored : 'auto',
      prices,
    });
  });

  /** The engine this person dictates with. Body `{ engine }`. */
  api.put('/dictation/engine', async (c) => {
    if (!deps.userUiPreferencesService) return c.json({ success: false, error: 'Dictation is not available on this workspace' }, 503);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!isDictationChoice(body.engine)) return c.json({ success: false, error: 'Unknown engine' }, 400);
    deps.userUiPreferencesService.set(deps.config.serverId, c.get('userId') ?? 'local', DICTATION_CHOICE_PREFERENCE, body.engine);
    return c.json({ success: true });
  });

  /**
   * Codex: answer the browser's WebRTC offer with a transcription session on
   * the workspace's ChatGPT sign-in. Body `{ sdp, language? }` → `{ sdp }`.
   */
  api.post('/dictation/codex/call', async (c) => {
    const service = deps.dictationService;
    if (!service) return c.json({ success: false, error: 'Dictation is not available on this workspace' }, 503);
    if (!allowed(c)) return c.json({ success: false, error: 'Permission denied' }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const sdp = body.sdp;
    if (typeof sdp !== 'string' || !sdp.startsWith('v=0') || sdp.length > MAX_OFFER_BYTES) {
      return c.json({ success: false, error: 'Expected a WebRTC offer (sdp)' }, 400);
    }
    const result = await service.codexCall(sdp, { language: normalizeDictationLanguage(body.language) });
    if (!result.ok) return c.json({ success: false, error: result.error }, result.status as 409 | 502);
    return c.json({ success: true, sdp: result.sdp });
  });

  return api;
}
