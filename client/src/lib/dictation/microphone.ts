/**
 * Which microphone dictation listens to.
 *
 * Unset, every engine opens the system's default input — which, with a
 * headset, a webcam and a laptop's own mic all plugged in, is often not the
 * one the person is speaking into. The choice is a device id, and device ids
 * belong to one browser profile on one origin, so it is kept on this device
 * (localStorage), never synced to the account.
 *
 * A chosen microphone that is not plugged in is asked for as `ideal`, not
 * `exact`: the browser then opens the default rather than failing, and the
 * choice comes back into force the moment the device does.
 */

const STORAGE_KEY = 'runhq.dictation.microphone';
/** Fired on `window` when the chosen microphone changes (useMicrophones listens). */
export const MICROPHONE_CHANGED = 'runhq:dictation-microphone';

export interface Microphone {
  deviceId: string;
  /** Empty until the person has allowed the microphone on this site. */
  label: string;
}

/** The chosen microphone's device id, or null for the system default. */
export function chosenMicrophone(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

export function chooseMicrophone(deviceId: string | null): void {
  try {
    if (deviceId) localStorage.setItem(STORAGE_KEY, deviceId);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage refused (private mode): the choice holds for no one.
  }
  window.dispatchEvent(new Event(MICROPHONE_CHANGED));
}

/** Whether this page can capture the microphone itself (the coder engines need it). */
export function microphoneCaptureSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** The constraints every engine opens the microphone with. */
export function microphoneConstraints(deviceId: string | null = chosenMicrophone()): MediaStreamConstraints {
  return {
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
    },
  };
}
