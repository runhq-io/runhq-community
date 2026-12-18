/**
 * Platform detection utilities
 * Used to conditionally render features based on environment
 */

export const isElectron = typeof window !== 'undefined' &&
  typeof (window as { process?: { type?: string } }).process !== 'undefined' &&
  (window as { process?: { type?: string } }).process?.type === 'renderer';

export const isWeb = typeof window !== 'undefined' && !isElectron;

export const isBrowser = typeof window !== 'undefined';

export type Platform = 'electron' | 'web' | 'server';

export function getPlatform(): Platform {
  if (!isBrowser) return 'server';
  if (isElectron) return 'electron';
  return 'web';
}
