/**
 * Web-side companion to apps/mobile/src/lib/nativeBridge.ts.
 *
 * When the page runs inside the RN WebView (detected by the presence of
 * window.ReactNativeWebView), `installRunHqBridge()` installs `window.runhq`
 * — a tiny RPC client that proxies native-only services (image picker,
 * document picker, biometric prompt) through postMessage and resolves with
 * the RN-side response.
 *
 * When the page runs in a plain browser, `window.runhq` is NOT installed;
 * consumers must feature-detect with `if (window.runhq)` and fall back to
 * web-native equivalents (HTML <input type=file>, etc.).
 *
 * Security: incoming MessageEvents are gated on
 * `event.origin === window.location.origin`. The RN side already enforces
 * originWhitelist on the WebView's own navigation; this guard is
 * defense-in-depth in case a future bug lets a cross-origin iframe observe
 * the message channel.
 */

type PendingResolver = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
};

export interface RunHqBridge {
  pickImage(args?: { allowsEditing?: boolean; quality?: number }): Promise<unknown>;
  openDocument(args?: { types?: string[] }): Promise<unknown>;
  requestBiometric(args?: { reason?: string }): Promise<unknown>;
}

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(payload: string): void };
    runhq?: RunHqBridge;
  }
}

export function isRunningInRN(): boolean {
  return typeof window !== 'undefined' && typeof window.ReactNativeWebView !== 'undefined';
}

export function installRunHqBridge(): void {
  if (!isRunningInRN()) return;
  if (window.runhq) return; // already installed

  const pending = new Map<string, PendingResolver>();

  const send = (method: string, args?: Record<string, unknown>): Promise<unknown> => {
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      window.ReactNativeWebView!.postMessage(
        JSON.stringify({ type: 'runhq:request', id, method, args: args ?? {} }),
      );
    });
  };

  window.addEventListener('message', (event: MessageEvent) => {
    // Defense-in-depth origin guard. RN-side postMessage delivers as a
    // same-document message in WKWebView/Android System WebView, so
    // cross-origin responses are never legitimate.
    if (event.origin !== window.location.origin) return;
    if (typeof event.data !== 'string') return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as { type?: unknown }).type !== 'runhq:response'
    ) {
      return;
    }
    const response = parsed as {
      id?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    if (typeof response.id !== 'string') return;

    const slot = pending.get(response.id);
    if (!slot) return;
    pending.delete(response.id);
    if (response.error) {
      const code = typeof response.error.code === 'string' ? response.error.code : 'bridge_error';
      const message =
        typeof response.error.message === 'string'
          ? response.error.message
          : 'Bridge call failed';
      slot.reject(new Error(`${code}: ${message}`));
    } else {
      slot.resolve(response.result);
    }
  });

  window.runhq = {
    pickImage: (args) => send('pickImage', args as Record<string, unknown> | undefined),
    openDocument: (args) => send('openDocument', args as Record<string, unknown> | undefined),
    requestBiometric: (args) =>
      send('requestBiometric', args as Record<string, unknown> | undefined),
  };
}
