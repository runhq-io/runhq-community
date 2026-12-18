import { describe, it, expect } from 'vitest';
import { isPublishChange, canonicalVisibilityUpdate, effectiveVisibility } from './todoPublish.js';

describe('isPublishChange', () => {
  it('is true only when isPublished is present and differs from existing', () => {
    expect(isPublishChange({ isPublished: true }, { isPublished: false })).toBe(true);
    expect(isPublishChange({ isPublished: false }, { isPublished: true })).toBe(true);
  });
  it('is false when isPublished is absent', () => {
    expect(isPublishChange({}, { isPublished: false })).toBe(false);
    expect(isPublishChange({ title: 'x' } as any, { isPublished: true })).toBe(false);
  });
  it('is false when isPublished matches existing (no-op)', () => {
    expect(isPublishChange({ isPublished: true }, { isPublished: true })).toBe(false);
  });
});

describe('canonicalVisibilityUpdate', () => {
  it('returns undefined when nothing forces a visibility change', () => {
    expect(canonicalVisibilityUpdate({}, { visibility: 'private' })).toBeUndefined();
    expect(canonicalVisibilityUpdate({ isPublished: false }, { visibility: 'private' })).toBeUndefined();
  });
  it('promotes to public when publishing a non-public task', () => {
    expect(canonicalVisibilityUpdate({ isPublished: true }, { visibility: 'private' })).toBe('public');
  });
  it('returns undefined when publishing an already-public task', () => {
    expect(canonicalVisibilityUpdate({ isPublished: true }, { visibility: 'public' })).toBeUndefined();
  });
  it('honors an explicit visibility in the same request over publish-promotion', () => {
    expect(canonicalVisibilityUpdate({ isPublished: true, visibility: 'private' }, { visibility: 'public' })).toBe('private');
    expect(canonicalVisibilityUpdate({ visibility: 'public' }, { visibility: 'private' })).toBe('public');
  });
});

describe('effectiveVisibility', () => {
  it('falls back to existing visibility when no change is forced', () => {
    expect(effectiveVisibility({}, { visibility: 'private' })).toBe('private');
    expect(effectiveVisibility({ isPublished: false }, { visibility: 'public' })).toBe('public');
  });
  it('returns the forced/explicit visibility when one applies', () => {
    expect(effectiveVisibility({ isPublished: true }, { visibility: 'private' })).toBe('public');
    expect(effectiveVisibility({ visibility: 'private' }, { visibility: 'public' })).toBe('private');
  });
});
