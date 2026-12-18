/**
 * Which engine hears a person dictating — one vocabulary for the workspace
 * server, the console and the RunHQ app.
 *
 *   auto        the field's coder when the workspace is signed in to it, the
 *               other coder, then the device's own recognizer
 *   claude      Claude's speech-to-text, on the workspace's Claude sign-in
 *   codex       OpenAI's realtime transcription, on the workspace's ChatGPT sign-in
 *   elevenlabs, deepgram, openai
 *               that service on RunHQ's key, billed to the workspace's owner by
 *               the second of audio
 *   browser     the device's own recognizer
 */
export const DICTATION_CLOUD_ENGINES = ['elevenlabs', 'deepgram', 'openai'] as const;
export type DictationCloudEngine = (typeof DICTATION_CLOUD_ENGINES)[number];

export const DICTATION_CHOICES = ['auto', 'claude', 'codex', ...DICTATION_CLOUD_ENGINES, 'browser'] as const;
export type DictationChoice = (typeof DICTATION_CHOICES)[number];

export function isDictationCloudEngine(value: unknown): value is DictationCloudEngine {
  return (DICTATION_CLOUD_ENGINES as readonly unknown[]).includes(value);
}

export function isDictationChoice(value: unknown): value is DictationChoice {
  return (DICTATION_CHOICES as readonly unknown[]).includes(value);
}

/** The microphone's socket for the engines on RunHQ's keys (`?engine=`). */
export const DICTATION_CLOUD_SOCKET_PATH = '/dictation/cloud';

/** What `GET /api/dictation/engines` answers. An older server sends the coders alone. */
export interface DictationEngines {
  claude: boolean;
  codex: boolean;
  elevenlabs?: boolean;
  deepgram?: boolean;
  openai?: boolean;
  chosen?: DictationChoice;
  /** What each engine on RunHQ's keys costs the workspace, in cents per hour of audio. */
  prices?: Partial<Record<DictationCloudEngine, number>>;
}

/** The workspace's relay to the BE (`X-Server-Token`): PCM up, the same frames as `/dictation/claude` down. */
export const DICTATION_CLOUD_RELAY_PATH = '/api/dictation/relay';
/** Which engines RunHQ offers right now, with their prices. */
export const DICTATION_CLOUD_OFFER_PATH = '/api/dictation/offer';
