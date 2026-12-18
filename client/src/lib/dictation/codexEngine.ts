import {
  startCodexDictation as startShared,
  type CodexDictationCopy,
  type CodexPeerConnection,
} from '@runhq/ui/lib/dictation/codexEngine';
import type { DictationHandlers, DictationSession } from '@runhq/ui/lib/dictation/types';
import { microphoneConstraints } from './microphone';
import { describeMicrophoneError } from './types';

/**
 * Codex dictation in the browser: the shared engine
 * (packages/ui/src/lib/dictation/codexEngine.ts) on the browser's microphone
 * and WebRTC.
 */
const COPY: CodexDictationCopy = {
  microphoneError: describeMicrophoneError,
  sessionClosed: 'The Codex speech session closed.',
  connectFailed: 'Could not connect to Codex’s speech service.',
  couldNotStart: (detail) => (detail ? `Codex dictation could not start: ${detail}` : 'Codex dictation could not start.'),
  failed: 'Codex dictation failed.',
};

export function startCodexDictation(
  answerOffer: (sdp: string) => Promise<{ success: boolean; sdp?: string; error?: string }>,
  handlers: DictationHandlers,
): DictationSession {
  return startShared(
    answerOffer,
    handlers,
    {
      getMicrophone: () => navigator.mediaDevices.getUserMedia(microphoneConstraints()),
      createPeer: () => new RTCPeerConnection() as unknown as CodexPeerConnection,
    },
    COPY,
  );
}
