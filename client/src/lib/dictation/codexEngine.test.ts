// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startCodexDictation } from './codexEngine';
import type { DictationHandlers } from './types';

class FakeChannel {
  readyState: RTCDataChannelState = 'connecting';
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public label: string) {}
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 'closed'; }
  open() { this.readyState = 'open'; this.onopen?.(); }
  event(e: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(e) }); }
}

class FakePeer {
  static last: FakePeer | null = null;
  channel!: FakeChannel;
  tracks: MediaStreamTrack[] = [];
  remote: RTCSessionDescriptionInit | null = null;
  connectionState: RTCPeerConnectionState = 'new';
  closed = false;
  onconnectionstatechange: (() => void) | null = null;
  constructor() { FakePeer.last = this; }
  addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
  createDataChannel(label: string) { this.channel = new FakeChannel(label); return this.channel; }
  async createOffer() { return { type: 'offer', sdp: 'v=0 offer' }; }
  async setLocalDescription() {}
  async setRemoteDescription(d: RTCSessionDescriptionInit) { this.remote = d; }
  close() { this.closed = true; }
}

const track = { enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;

beforeEach(() => {
  FakePeer.last = null;
  track.enabled = true;
  track.stop.mockClear();
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => stream) } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function handlers() {
  const events: string[] = [];
  const h: DictationHandlers = {
    onListening: () => events.push('listening'),
    onTranscript: (t) => events.push(`${t.final}|${t.interim}`),
    onError: (m) => events.push(`error:${m}`),
    onEnd: () => events.push('end'),
  };
  return { h, events };
}

async function connected(answer = vi.fn(async () => ({ success: true, sdp: 'v=0 answer' }))) {
  const { h, events } = handlers();
  const session = startCodexDictation(answer, h);
  await vi.waitFor(() => expect(FakePeer.last?.remote).toBeTruthy());
  const channel = FakePeer.last!.channel;
  channel.open();
  return { session, channel, events, answer };
}

describe('startCodexDictation', () => {
  it('offers the microphone over WebRTC, has the workspace answer, and listens once the event channel opens', async () => {
    const { channel, events, answer } = await connected();
    expect(answer).toHaveBeenCalledWith('v=0 offer');
    expect(FakePeer.last!.tracks).toEqual([track]);
    expect(channel.label).toBe('oai-events');
    expect(FakePeer.last!.remote).toEqual({ type: 'answer', sdp: 'v=0 answer' });
    expect(events).toEqual(['listening']);
  });

  it('shows each speech item as it is transcribed, and settles it when completed', async () => {
    const { channel, events } = await connected();
    channel.event({ type: 'input_audio_buffer.speech_started', item_id: 'a' });
    channel.event({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: 'what' });
    channel.event({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: ' your country' });
    channel.event({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null });
    channel.event({ type: 'input_audio_buffer.speech_started', item_id: 'b' });
    channel.event({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'b', delta: 'Ask' });
    channel.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'what your country can do for you.' });
    expect(events.slice(1)).toEqual([
      '|what',
      '|what your country',
      '|what your country Ask',
      'what your country can do for you.|Ask',
    ]);
  });

  it('a later item that finishes first stays after the earlier one', async () => {
    const { channel, events } = await connected();
    channel.event({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null });
    channel.event({ type: 'input_audio_buffer.committed', item_id: 'b', previous_item_id: 'a' });
    channel.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: 'second.' });
    channel.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'First,' });
    expect(events.slice(1)).toEqual(['|second.', 'First, second.|']);
  });

  it('a stop mutes the microphone, commits the speech in flight, and ends once it is transcribed', async () => {
    const { session, channel, events } = await connected();
    channel.event({ type: 'input_audio_buffer.speech_started', item_id: 'a' });
    channel.event({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: 'ask what' });
    session.stop();
    expect(track.enabled).toBe(false);
    expect(channel.sent).toEqual(['{"type":"input_audio_buffer.commit"}']);
    expect(events.at(-1)).not.toBe('end');
    channel.event({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null });
    channel.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'Ask what you can do.' });
    expect(events.slice(-2)).toEqual(['Ask what you can do.|', 'end']);
    expect(track.stop).toHaveBeenCalled();
    expect(FakePeer.last!.closed).toBe(true);
  });

  it('a stop with nothing new said ends when the empty commit is refused — no error shown', async () => {
    const { session, channel, events } = await connected();
    session.stop();
    channel.event({ type: 'error', error: { message: 'buffer too small', code: 'input_audio_buffer_commit_empty' } });
    expect(events).toEqual(['listening', 'end']);
  });

  it('a stop whose last words never come still ends', async () => {
    const { session, channel, events } = await connected();
    channel.event({ type: 'input_audio_buffer.speech_started', item_id: 'a' });
    session.stop();
    vi.advanceTimersByTime(6_000);
    expect(events.at(-1)).toBe('end');
  });

  it('a refused session ends with the workspace\'s reason', async () => {
    const { h, events } = handlers();
    startCodexDictation(async () => ({ success: false, error: 'Codex is not signed in with ChatGPT on this workspace.' }), h);
    await vi.waitFor(() => expect(events).toContain('end'));
    expect(events).toEqual(['error:Codex is not signed in with ChatGPT on this workspace.', 'end']);
    expect(track.stop).toHaveBeenCalled();
  });

  it('abort drops it all and reports nothing more', async () => {
    const { session, channel, events } = await connected();
    session.abort();
    channel.event({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'late' });
    expect(events).toEqual(['listening']);
    expect(FakePeer.last!.closed).toBe(true);
  });

  it.each(['abort', 'stop'] as const)('a %s before the microphone opens still releases it once it does', async (how) => {
    let grant!: (s: MediaStream) => void;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(() => new Promise<MediaStream>((r) => { grant = r; })) } });
    const { h, events } = handlers();
    const session = startCodexDictation(vi.fn(), h);
    session[how]();
    grant(stream);
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalled());
    expect(FakePeer.last).toBeNull();
    expect(events).toEqual(how === 'stop' ? ['end'] : []);
  });
});
