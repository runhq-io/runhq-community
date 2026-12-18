import { microphoneConstraints } from './microphone';

/**
 * The microphone as 16 kHz mono 16-bit PCM — the audio Claude's
 * speech-to-text takes — in ~100 ms chunks.
 *
 * The audio graph runs at the device's own rate (asking an AudioContext for
 * 16 kHz is not portable: Firefox refuses to connect a microphone to a
 * context at a different rate), and an AudioWorklet brings it down: each
 * output sample is the mean of the input samples that fall in its period —
 * a box filter, enough to keep speech-band aliasing out — then clamped to
 * 16 bits. Where the page can't load a worklet, a ScriptProcessor runs the
 * same downsampler (`makePcm16Downsampler`).
 */

export const PCM_SAMPLE_RATE = 16_000;
/** Samples per chunk: 100 ms. */
const CHUNK_SAMPLES = 1_600;
const PROCESSOR = 'runhq-pcm16-capture';
const RESUME_TIMEOUT_MS = 3_000;

/**
 * The resampler both capture paths run: each output sample is the mean of the
 * input samples in its period, clamped to 16 bits, handed over in chunks of
 * `chunkSamples`. Self-contained (no outside references) because it is also
 * shipped into the AudioWorklet as source text — the worklet and the
 * ScriptProcessor fallback run this same function.
 */
export function makePcm16Downsampler(ratio: number, chunkSamples: number, emit: (pcm: ArrayBuffer) => void) {
  let chunk = new Int16Array(chunkSamples);
  let filled = 0;
  let sum = 0;
  let count = 0;
  let position = 0;
  return {
    push(channel: Float32Array) {
      for (let i = 0; i < channel.length; i++) {
        sum += channel[i];
        count++;
        position += 1;
        if (position < ratio) continue;
        position -= ratio;
        const sample = Math.max(-1, Math.min(1, sum / count));
        sum = 0;
        count = 0;
        chunk[filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        if (filled === chunk.length) {
          emit(chunk.buffer);
          chunk = new Int16Array(chunkSamples);
          filled = 0;
        }
      }
    },
    /** The partial chunk, if any. */
    flush() {
      if (filled > 0) emit(chunk.slice(0, filled).buffer);
      chunk = new Int16Array(chunkSamples);
      filled = 0;
    },
  };
}

const WORKLET_SOURCE = `
const makePcm16Downsampler = ${makePcm16Downsampler.toString()};
class Pcm16Capture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, chunkSamples } = options.processorOptions;
    this.downsampler = makePcm16Downsampler(sampleRate / targetRate, chunkSamples, (out) => this.port.postMessage(out, [out]));
    this.port.onmessage = (event) => {
      if (event.data !== 'flush') return;
      this.downsampler.flush();
      this.port.postMessage('flushed');
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.downsampler.push(channel);
    return true;
  }
}
registerProcessor('${PROCESSOR}', Pcm16Capture);
`;

/** ScriptProcessor buffer: ~85 ms at 48 kHz. */
const SCRIPT_PROCESSOR_FRAMES = 4096;

export interface PcmCapture {
  /** Stop listening; resolves once the last partial chunk has been delivered and the microphone released. */
  stop: () => Promise<void>;
  /** Release the microphone now, dropping anything not yet delivered. */
  release: () => void;
}

/**
 * Open the microphone and start delivering PCM. Rejects with the browser's
 * own error (see `describeMicrophoneError`) when it cannot be opened.
 */
export async function openPcmCapture(onChunk: (pcm: ArrayBuffer) => void): Promise<PcmCapture> {
  const stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints());
  const context = new AudioContext();
  const releaseAll = () => {
    stream.getTracks().forEach((t) => t.stop());
    void context.close().catch(() => undefined);
  };
  // The sink the microphone feeds, and how to ask it for its partial chunk.
  // An AudioWorklet where the page lets one load (its module is a blob: URL,
  // which a site's Content-Security-Policy may refuse — the widget runs on
  // customers' pages); else a ScriptProcessor running the same downsampler on
  // the main thread.
  let sink: { disconnect: () => void; flush: () => void };
  let released = false;
  let flushed: (() => void) | null = null;
  const deliver = (pcm: ArrayBuffer) => {
    if (!released) onChunk(pcm);
  };
  try {
    const source = context.createMediaStreamSource(stream);
    const worklet = await openWorkletSink(context).catch(() => null);
    if (worklet) {
      worklet.port.onmessage = (event: MessageEvent<ArrayBuffer | 'flushed'>) => {
        if (released) return;
        if (event.data === 'flushed') flushed?.();
        else deliver(event.data);
      };
      source.connect(worklet);
      sink = { disconnect: () => { worklet.port.onmessage = null; worklet.disconnect(); }, flush: () => worklet.port.postMessage('flush') };
    } else {
      const downsampler = makePcm16Downsampler(context.sampleRate / PCM_SAMPLE_RATE, CHUNK_SAMPLES, deliver);
      const processor = context.createScriptProcessor(SCRIPT_PROCESSOR_FRAMES, 1, 1);
      processor.onaudioprocess = (event) => downsampler.push(event.inputBuffer.getChannelData(0));
      source.connect(processor);
      // A ScriptProcessor only runs while connected to the destination; it
      // writes nothing to its output, so nothing is heard.
      processor.connect(context.destination);
      sink = {
        disconnect: () => { processor.onaudioprocess = null; processor.disconnect(); },
        flush: () => { downsampler.flush(); flushed?.(); },
      };
    }
    // A context created outside a gesture's call stack may start suspended,
    // and a resume the browser will not grant may never settle — bounded, so
    // the microphone is released rather than held by a capture never handed back.
    if (context.state === 'suspended') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        context.resume(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The browser did not start audio capture.')), RESUME_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
    }
  } catch (err) {
    releaseAll();
    throw err;
  }

  const release = () => {
    if (released) return;
    released = true;
    sink.disconnect();
    releaseAll();
  };
  return {
    release,
    stop: () =>
      new Promise<void>((resolve) => {
        if (released) return resolve();
        // The track stops first so nothing new arrives; the worklet then
        // hands over its partial chunk. Bounded, in case the context is gone.
        stream.getTracks().forEach((t) => t.stop());
        const done = () => {
          clearTimeout(timer);
          release();
          resolve();
        };
        const timer = setTimeout(done, 300);
        flushed = done;
        sink.flush();
      }),
  };
}

/** The AudioWorklet sink, or a rejection where the page cannot load one. */
async function openWorkletSink(context: AudioContext): Promise<AudioWorkletNode> {
  if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') throw new Error('AudioWorklet unavailable');
  const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
  try {
    await context.audioWorklet.addModule(moduleUrl);
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
  // No outputs: a sink, rendered for as long as the microphone feeds it.
  return new AudioWorkletNode(context, PROCESSOR, {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { targetRate: PCM_SAMPLE_RATE, chunkSamples: CHUNK_SAMPLES },
  });
}
