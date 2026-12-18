import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserTimeZone, supportedTimeZones, timeZoneOptions } from './timezones';

type IntlWithZones = typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
const intl = Intl as IntlWithZones;
const original = intl.supportedValuesOf;

afterEach(() => {
  intl.supportedValuesOf = original;
  vi.restoreAllMocks();
});

describe('timeZoneOptions', () => {
  it('puts the named zones first, in order, then the runtime list — each once', () => {
    intl.supportedValuesOf = () => ['America/New_York', 'Europe/London', 'Asia/Kolkata'];
    expect(timeZoneOptions('Europe/London', 'UTC')).toEqual(['Europe/London', 'UTC', 'America/New_York', 'Asia/Kolkata']);
  });

  it('drops empty names', () => {
    intl.supportedValuesOf = () => ['Europe/London'];
    expect(timeZoneOptions('', 'UTC')).toEqual(['UTC', 'Europe/London']);
  });

  it('still offers the named zones on a runtime without supportedValuesOf, or one that throws', () => {
    intl.supportedValuesOf = undefined;
    expect(timeZoneOptions('Asia/Calcutta', 'UTC')).toEqual(['Asia/Calcutta', 'UTC']);
    intl.supportedValuesOf = () => { throw new RangeError('nope'); };
    expect(supportedTimeZones()).toEqual([]);
  });
});

describe('browserTimeZone', () => {
  it('is the resolved zone, or UTC when the runtime cannot say', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => ({ resolvedOptions: () => ({ timeZone: 'Europe/Paris' }) }) as Intl.DateTimeFormat);
    expect(browserTimeZone()).toBe('Europe/Paris');
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new Error('no Intl'); });
    expect(browserTimeZone()).toBe('UTC');
  });
});
