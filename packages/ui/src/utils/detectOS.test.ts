import { describe, it, expect } from 'vitest';
import { detectOS } from './detectOS';

describe('detectOS', () => {
  it('detects macOS', () => {
    expect(detectOS('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('mac');
  });
  it('detects Windows', () => {
    expect(detectOS('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
  });
  it('detects Linux', () => {
    expect(detectOS('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
  });
  it('falls back to unknown', () => {
    expect(detectOS('SomeBot/1.0')).toBe('unknown');
  });
});
