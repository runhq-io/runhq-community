import { describe, it, expect } from 'vitest';
import { targetSize, canSendAsIs, MAX_IMAGE_EDGE, MAX_PASSTHROUGH_BASE64_CHARS } from './claudeImageAttachment';

describe('targetSize', () => {
  it('leaves a picture already inside the cap alone', () => {
    expect(targetSize(1200, 800)).toEqual({ width: 1200, height: 800 });
  });

  it('caps the long edge and keeps the aspect ratio, landscape or portrait', () => {
    expect(targetSize(3200, 1600)).toEqual({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE / 2 });
    expect(targetSize(1600, 3200)).toEqual({ width: MAX_IMAGE_EDGE / 2, height: MAX_IMAGE_EDGE });
  });

  it('never rounds a dimension away to nothing', () => {
    expect(targetSize(10_000, 3).height).toBe(1);
  });

  it('never enlarges', () => {
    expect(targetSize(40, 40)).toEqual({ width: 40, height: 40 });
  });
});

describe('canSendAsIs', () => {
  const base = { width: 800, height: 600, base64Chars: 40_000, mediaType: 'image/png' };

  it('passes a small screenshot straight through — re-encoding would only blur it', () => {
    expect(canSendAsIs(base)).toBe(true);
  });

  it('rejects a picture larger than the size the API itself works at', () => {
    expect(canSendAsIs({ ...base, width: 3000 })).toBe(false);
  });

  it('rejects a payload too big to keep in a transcript, even at a modest size', () => {
    expect(canSendAsIs({ ...base, base64Chars: MAX_PASSTHROUGH_BASE64_CHARS + 1 })).toBe(false);
  });

  it('rejects a format the server will not accept', () => {
    expect(canSendAsIs({ ...base, mediaType: 'image/bmp' })).toBe(false);
    expect(canSendAsIs({ ...base, mediaType: 'image/gif' })).toBe(true);
  });
});
