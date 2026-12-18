import { vi } from 'vitest';

/**
 * A stand-in for the browser's `SpeechRecognition`, driven by the test.
 * `installFakeSpeechRecognition()` in a `beforeEach` exposes it on `window`
 * (and resets it); `uninstallFakeSpeechRecognition()` in `afterEach` removes
 * both the standard and the WebKit-prefixed constructor.
 */
export class FakeRecognition {
  static instances: FakeRecognition[] = [];
  /** When set, `start()` throws it — what a busy recognizer does. */
  static failStart: Error | null = null;
  continuous = false;
  interimResults = false;
  onresult: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onstart: (() => void) | null = null;
  start = vi.fn(() => {
    if (FakeRecognition.failStart) throw FakeRecognition.failStart;
    this.onstart?.();
  });
  stop = vi.fn();
  abort = vi.fn();
  constructor() {
    FakeRecognition.instances.push(this);
  }
  /**
   * Deliver one `result` event carrying the whole session's results so far.
   * `confidence` defaults to 0.9; Chrome on Android gives its partial copies 0.
   */
  results(segments: Array<{ text: string; final: boolean; confidence?: number }>) {
    const list = segments.map((s) =>
      Object.assign([{ transcript: s.text, confidence: s.confidence ?? 0.9 }], { isFinal: s.final, length: 1 }),
    );
    this.onresult?.({ resultIndex: 0, results: Object.assign(list, { length: list.length }) });
  }
  error(code: string) {
    this.onerror?.({ error: code, message: '' });
  }
  end() {
    this.onend?.();
  }
}

export const speechWindow = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };

export function installFakeSpeechRecognition(): void {
  FakeRecognition.instances = [];
  FakeRecognition.failStart = null;
  speechWindow.SpeechRecognition = FakeRecognition;
}

export function uninstallFakeSpeechRecognition(): void {
  delete speechWindow.SpeechRecognition;
  delete speechWindow.webkitSpeechRecognition;
}
