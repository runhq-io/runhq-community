import { describe, expect, it } from 'vitest';
import { makePcm16Downsampler } from './pcmCapture';

describe('makePcm16Downsampler', () => {
  it('runs standalone from its own source text (the AudioWorklet ships it that way)', async () => {
    const rebuilt = new Function(`return (${makePcm16Downsampler.toString()});`)() as typeof makePcm16Downsampler;
    const out: Int16Array[] = [];
    // 48 kHz → 16 kHz: every 3 input samples become one; a chunk of 4 samples.
    const d = rebuilt(3, 4, (pcm) => out.push(new Int16Array(pcm)));
    d.push(new Float32Array([1, 1, 1, -1, -1, -1, 0.5, 0.5, 0.5, 0, 0, 0, 1, 1, 1]));
    expect(Array.from(out[0])).toEqual([0x7fff, -0x8000, Math.trunc(0.5 * 0x7fff), 0]);
    d.flush();
    expect(Array.from(out[1])).toEqual([0x7fff]);
  });
});
