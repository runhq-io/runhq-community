/**
 * Dictation engines on the edition's own speech-to-text keys (the cloud: RunHQ's, metered and billed by the BE —
 * ee/services/dictation/CloudDictation.ts). An edition without any offers none: the dictation routes then list no such
 * engine and refuse its socket.
 */
import type { DictationCloudEngine } from '@runhq/server-protocol';
import type { VoiceStream, VoiceStreamHandlers } from './claudeVoiceStream.js';

/** Cents per hour of audio, per engine on offer. */
export type DictationPrices = Partial<Record<DictationCloudEngine, number>>;

export interface HostedDictation {
  /** The engines on offer. None when the edition cannot say: no field then offers one. Never throws. */
  prices(): Promise<DictationPrices>;
  /** A live transcription of the microphone on `engine`. */
  open(engine: DictationCloudEngine, options: { language: string }, handlers: VoiceStreamHandlers): VoiceStream;
}
