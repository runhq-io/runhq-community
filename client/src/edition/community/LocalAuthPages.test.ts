import { describe, expect, it } from 'vitest';
import { returnPathOf } from './LocalAuthPages';
import { localSectionFor } from './LocalAccountSettings';

describe('returnPathOf', () => {
  it('returns to a relative path only', () => {
    expect(returnPathOf('?returnTo=%2Fserver%2Fs1%2Fproject%2Fp')).toBe('/server/s1/project/p');
    expect(returnPathOf('')).toBe('/');
    expect(returnPathOf('?returnTo=https%3A%2F%2Fevil.example')).toBe('/');
    expect(returnPathOf('?returnTo=%2F%2Fevil.example')).toBe('/');
  });
});

describe('localSectionFor', () => {
  it('lands a cloud account-settings link on its local page, and the cloud-only ones on Account', () => {
    expect(localSectionFor('security')).toBe('security');
    expect(localSectionFor('appearance')).toBe('appearance');
    expect(localSectionFor('about')).toBe('about');
    expect(localSectionFor('billing')).toBe('account');
    expect(localSectionFor('usage')).toBe('account');
    expect(localSectionFor('computers')).toBe('account');
    expect(localSectionFor(undefined)).toBe('account');
  });
});
