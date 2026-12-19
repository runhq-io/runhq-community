// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBrowserDictation, type SpeechRecognitionConstructor } from './browserSpeech';
import { startDictation } from './engines';
import { chooseMicrophone, chosenMicrophone, microphoneConstraints } from './microphone';

afterEach(() => {
  localStorage.clear();
});

describe('microphone choice', () => {
  it('opens the system default until a microphone is chosen', () => {
    expect(chosenMicrophone()).toBeNull();
    expect((microphoneConstraints().audio as MediaTrackConstraints).deviceId).toBeUndefined();
  });

  it('asks for the chosen microphone, falling back to the default when it is unplugged', () => {
    chooseMicrophone('usb-headset');
    expect(chosenMicrophone()).toBe('usb-headset');
    expect((microphoneConstraints().audio as MediaTrackConstraints).deviceId).toEqual({ ideal: 'usb-headset' });
    chooseMicrophone(null);
    expect(chosenMicrophone()).toBeNull();
  });
});

function fakeRecognizer() {
  const instance = {
    continuous: false,
    interimResults: false,
    onresult: null,
    onerror: null,
    onend: null as (() => void) | null,
    start: vi.fn(),
    stop: vi.fn((): void => { instance.onend?.(); }),
    abort: vi.fn(),
  };
  // Called with `new`: a constructor that hands back the fake instance.
  const Recognizer = vi.fn(function () { return instance; }) as unknown as SpeechRecognitionConstructor;
  return { Recognizer, instance };
}

const handlers = () => ({ onListening: vi.fn(), onTranscript: vi.fn(), onError: vi.fn(), onEnd: vi.fn() });

describe('browser recognizer on a chosen microphone', () => {
  it('starts on the default input when none is chosen', () => {
    const { Recognizer, instance } = fakeRecognizer();
    const h = handlers();
    startBrowserDictation(Recognizer, false, h);
    expect(instance.start).toHaveBeenCalledWith();
    expect(h.onListening).toHaveBeenCalled();
  });

  it('starts on the chosen microphone’s track and releases it when the session ends', async () => {
    const { Recognizer, instance } = fakeRecognizer();
    const track = { stop: vi.fn() } as unknown as MediaStreamTrack;
    const h = handlers();
    const session = startBrowserDictation(Recognizer, false, h, async () => track);
    await Promise.resolve();
    await Promise.resolve();
    expect(instance.start).toHaveBeenCalledWith(track);
    expect(h.onListening).toHaveBeenCalled();
    session.stop();
    expect(track.stop).toHaveBeenCalled();
    expect(h.onEnd).toHaveBeenCalledTimes(1);
  });

  it('lets go of a microphone that opens after the session was stopped', async () => {
    const { Recognizer, instance } = fakeRecognizer();
    const track = { stop: vi.fn() } as unknown as MediaStreamTrack;
    let grant!: (t: MediaStreamTrack) => void;
    const h = handlers();
    const session = startBrowserDictation(Recognizer, false, h, () => new Promise((r) => { grant = r; }));
    session.stop();
    grant(track);
    await Promise.resolve();
    await Promise.resolve();
    expect(instance.start).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(h.onEnd).toHaveBeenCalledTimes(1);
  });

  it('reports a microphone that cannot be opened', async () => {
    const { Recognizer } = fakeRecognizer();
    const h = handlers();
    startBrowserDictation(Recognizer, false, h, () => Promise.reject(new DOMException('busy', 'NotReadableError')));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.onError).toHaveBeenCalledWith('The microphone is in use by another application.');
    expect(h.onEnd).toHaveBeenCalledTimes(1);
  });
});

describe('starting the browser engine', () => {
  it('opens the chosen microphone and hands its track to the recognizer', async () => {
    const { Recognizer, instance } = fakeRecognizer();
    const track = { stop: vi.fn() } as unknown as MediaStreamTrack;
    const getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track] }) as unknown as MediaStream);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: Recognizer });
    chooseMicrophone('usb-headset');
    startDictation('browser', handlers());
    await vi.waitFor(() => expect(instance.start).toHaveBeenCalledWith(track));
    expect(getUserMedia).toHaveBeenCalledWith(microphoneConstraints('usb-headset'));
  });
});
