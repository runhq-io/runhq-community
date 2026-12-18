import { isDictationCloudEngine, type DictationEngines } from '@runhq/server-protocol';
import { entitledDictationEngines, loadServerEntitlements, useServerStore } from '@runhq/ui';
import { findRecognizer, sendsPartialCopies, startBrowserDictation } from './browserSpeech';
import { startClaudeDictation } from './claudeEngine';
import { startCodexDictation } from './codexEngine';
import { chosenMicrophone, microphoneCaptureSupported, microphoneConstraints } from './microphone';
import { dictationLanguage, type DictationEngineKind, type DictationHandlers, type DictationSession } from './types';

/**
 * Which engine a dictation field uses, and starting it.
 *
 * A field may prefer a coder (a Claude chat's composer prefers Claude's
 * engine, a Codex chat's prefers Codex's). The preferred coder's engine is
 * used when the workspace is signed in to it, else the other coder's, else
 * the browser's own recognizer — the coders' engines hear far better.
 *
 * The person's own choice (Settings › Voice) comes first, over any field's
 * preference, for as long as that engine can run here.
 *
 * RunHQ's engines (ElevenLabs, Deepgram, OpenAI) run on RunHQ AI, billed to
 * the workspace's owner: on a plan without voice (RunHQ Free) they cannot run
 * here, whatever the workspace offers, so a press uses a coder's engine or the
 * browser's instead of failing at the relay — and Settings › Voice says why.
 */

export type CoderEngineKind = 'claude' | 'codex';
export type CoderEngines = DictationEngines;

const NONE: CoderEngines = { claude: false, codex: false };
/** A sign-in made or ended elsewhere is noticed within this long. */
const ENGINES_TTL_MS = 60_000;

let cached: { engines: CoderEngines; at: number; server: string | null } | null = null;
let inflight: Promise<CoderEngines> | null = null;

function dictationApi() {
  return typeof window !== 'undefined' ? window.server?.dictation : undefined;
}

/** The coder engines signed in on the connected workspace — shared by every field, refreshed after a minute. */
export function loadCoderEngines(): Promise<CoderEngines> {
  const api = dictationApi();
  if (!api) return Promise.resolve(NONE);
  const server = window.server?.connection?.serverUrl ?? null;
  if (cached && cached.server === server && Date.now() - cached.at < ENGINES_TTL_MS) return Promise.resolve(cached.engines);
  if (inflight) return inflight;
  const serverId = useServerStore.getState().currentServerId;
  const loading = Promise.all([
    api.engines().catch((): CoderEngines => NONE),
    serverId ? loadServerEntitlements(serverId) : Promise.resolve(null),
  ])
    .then(([offered, plan]) => entitledDictationEngines(offered, plan))
    .then((engines: CoderEngines) => {
      cached = { engines, at: Date.now(), server };
      return engines;
    })
    .finally(() => { inflight = null; });
  inflight = loading;
  return loading;
}

/** What `loadCoderEngines` last answered for this workspace, if it is still current. */
export function knownCoderEngines(): CoderEngines | null {
  // No workspace API (a page outside the app): there is nothing to ask.
  if (!dictationApi()) return NONE;
  const server = typeof window !== 'undefined' ? (window.server?.connection?.serverUrl ?? null) : null;
  return cached && cached.server === server && Date.now() - cached.at < ENGINES_TTL_MS ? cached.engines : null;
}

/**
 * What was last loaded for this workspace, however long ago. A press starts
 * on it rather than waiting on the network: the microphone and the browser's
 * recognizer are best started inside the click itself.
 */
export function lastCoderEngines(): CoderEngines | null {
  if (!dictationApi()) return NONE;
  const server = typeof window !== 'undefined' ? (window.server?.connection?.serverUrl ?? null) : null;
  return cached && cached.server === server ? cached.engines : null;
}

/** The person changed the choice or a key: every field's next press uses what is true now. */
export function refreshCoderEngines(): Promise<CoderEngines> {
  cached = null;
  return loadCoderEngines();
}

/** Test seam: forget what was loaded. */
export function resetCoderEnginesForTests(): void {
  cached = null;
  inflight = null;
}

export function browserDictationSupported(): boolean {
  return findRecognizer() !== null;
}

export function chooseEngine(preferred: CoderEngineKind | undefined, coders: CoderEngines, browser: boolean): DictationEngineKind | null {
  const chosen = coders.chosen;
  if (chosen === 'browser' && browser) return 'browser';
  if (microphoneCaptureSupported()) {
    if (chosen && chosen !== 'auto' && chosen !== 'browser' && coders[chosen]) return chosen;
    const order: CoderEngineKind[] = preferred === 'codex' ? ['codex', 'claude'] : ['claude', 'codex'];
    const coder = order.find((kind) => coders[kind]);
    if (coder) return coder;
  }
  return browser ? 'browser' : null;
}

export function startDictation(engine: DictationEngineKind, handlers: DictationHandlers): DictationSession {
  const api = dictationApi();
  if (engine === 'claude') {
    const url = api?.claudeSocketUrl(dictationLanguage());
    if (url) return startClaudeDictation(url, handlers);
  } else if (isDictationCloudEngine(engine)) {
    // The same audio socket as Claude's: PCM up, the utterance in flight back.
    const url = api?.cloudSocketUrl(engine, dictationLanguage());
    if (url) return startClaudeDictation(url, handlers);
  } else if (engine === 'codex') {
    if (api) return startCodexDictation((sdp) => api.codexCall(sdp, dictationLanguage()), handlers);
  } else {
    const Recognizer = findRecognizer();
    if (Recognizer) {
      // Only a chosen microphone is opened here: the default is the
      // recognizer's own, started inside the click with no detour.
      const chosen = chosenMicrophone();
      const openMicrophone = chosen && microphoneCaptureSupported()
        ? async () => {
          const stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints(chosen));
          return stream.getAudioTracks()[0];
        }
        : undefined;
      return startBrowserDictation(Recognizer, sendsPartialCopies(), handlers, openMicrophone);
    }
  }
  handlers.onError('Dictation is not available here.');
  handlers.onEnd();
  return { stop: () => undefined, abort: () => undefined };
}

export const ENGINE_LABEL: Record<DictationEngineKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  elevenlabs: 'ElevenLabs',
  deepgram: 'Deepgram',
  openai: 'OpenAI',
  browser: 'the browser',
};
