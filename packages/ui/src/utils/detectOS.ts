export type DetectedOS = 'mac' | 'windows' | 'linux' | 'unknown';

export function detectOS(
  ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
): DetectedOS {
  if (/Mac OS X|Macintosh/.test(ua)) return 'mac';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux|X11/.test(ua)) return 'linux';
  return 'unknown';
}
