import { startClaudeDictation as startShared, type ClaudeDictationCopy } from '@runhq/ui/lib/dictation/claudeEngine';
import type { DictationHandlers, DictationSession } from '@runhq/ui/lib/dictation/types';
import { openPcmCapture } from './pcmCapture';
import { describeMicrophoneError } from './types';

/**
 * Claude dictation in the browser: the shared engine
 * (packages/ui/src/lib/dictation/claudeEngine.ts) on the browser's microphone
 * (`openPcmCapture`). The cloud's widget bundles this file and passes its
 * localized copy; the console uses the defaults.
 */
export type { ClaudeDictationCopy };

const DEFAULT_COPY: ClaudeDictationCopy = {
  microphoneError: describeMicrophoneError,
  connectionLost: 'Lost the connection to the workspace while dictating.',
};

export function startClaudeDictation(
  socketUrl: string,
  handlers: DictationHandlers,
  copy: ClaudeDictationCopy = DEFAULT_COPY,
): DictationSession {
  return startShared(socketUrl, handlers, openPcmCapture, copy);
}
