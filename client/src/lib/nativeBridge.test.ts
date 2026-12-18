// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installRunHqBridge, isRunningInRN } from './nativeBridge';

describe('isRunningInRN', () => {
  beforeEach(() => {
    delete (window as unknown as { ReactNativeWebView?: unknown }).ReactNativeWebView;
  });

  it('returns false when ReactNativeWebView is not present', () => {
    expect(isRunningInRN()).toBe(false);
  });

  it('returns true when ReactNativeWebView is present', () => {
    (window as unknown as { ReactNativeWebView: { postMessage: () => void } }).ReactNativeWebView =
      {
        postMessage: () => {},
      };
    expect(isRunningInRN()).toBe(true);
  });
});

describe('installRunHqBridge', () => {
  const postMessage = vi.fn();
  beforeEach(() => {
    postMessage.mockReset();
    (
      window as unknown as { ReactNativeWebView: { postMessage: typeof postMessage } }
    ).ReactNativeWebView = { postMessage };
    delete (window as unknown as { runhq?: unknown }).runhq;
  });
  afterEach(() => {
    delete (window as unknown as { ReactNativeWebView?: unknown }).ReactNativeWebView;
  });

  it('installs window.runhq when running inside the RN WebView', () => {
    installRunHqBridge();
    expect(
      typeof (window as unknown as { runhq: { pickImage: unknown } }).runhq.pickImage,
    ).toBe('function');
  });

  it('does NOT install window.runhq in a plain browser', () => {
    delete (window as unknown as { ReactNativeWebView?: unknown }).ReactNativeWebView;
    installRunHqBridge();
    expect((window as unknown as { runhq?: unknown }).runhq).toBeUndefined();
  });

  it('pickImage posts a runhq:request with method=pickImage and resolves on response', async () => {
    installRunHqBridge();
    const runhq = (window as unknown as { runhq: { pickImage: (args?: unknown) => Promise<unknown> } })
      .runhq;

    const resultPromise = runhq.pickImage({ quality: 0.5 });
    expect(postMessage).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(postMessage.mock.calls[0][0]);
    expect(sent.type).toBe('runhq:request');
    expect(sent.method).toBe('pickImage');
    expect(sent.args).toEqual({ quality: 0.5 });
    expect(typeof sent.id).toBe('string');

    // Simulate the RN side posting back a response.
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        data: JSON.stringify({
          type: 'runhq:response',
          id: sent.id,
          result: { canceled: false, asset: { uri: 'file://x.jpg', mimeType: 'image/jpeg' } },
        }),
      }),
    );

    await expect(resultPromise).resolves.toEqual({
      canceled: false,
      asset: { uri: 'file://x.jpg', mimeType: 'image/jpeg' },
    });
  });

  it('rejects when the response carries an error', async () => {
    installRunHqBridge();
    const runhq = (window as unknown as { runhq: { requestBiometric: () => Promise<unknown> } })
      .runhq;
    const promise = runhq.requestBiometric();
    const sent = JSON.parse(postMessage.mock.calls[0][0]);
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        data: JSON.stringify({
          type: 'runhq:response',
          id: sent.id,
          error: { code: 'no_hardware', message: 'No biometric hardware' },
        }),
      }),
    );
    await expect(promise).rejects.toThrow(/no_hardware/);
  });

  it('ignores response events from foreign origins (defense-in-depth)', async () => {
    installRunHqBridge();
    const runhq = (window as unknown as { runhq: { pickImage: () => Promise<unknown> } }).runhq;
    const promise = runhq.pickImage();
    const sent = JSON.parse(postMessage.mock.calls[0][0]);

    // Foreign-origin response — must be ignored.
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://evil.example',
        data: JSON.stringify({
          type: 'runhq:response',
          id: sent.id,
          result: { canceled: true },
        }),
      }),
    );

    // Same-origin response — must resolve.
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        data: JSON.stringify({
          type: 'runhq:response',
          id: sent.id,
          result: { canceled: true },
        }),
      }),
    );
    await expect(promise).resolves.toEqual({ canceled: true });
  });
});
