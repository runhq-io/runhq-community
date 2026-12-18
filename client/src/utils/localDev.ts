/**
 * Local Development Detection
 *
 * Provides seamless local development experience:
 * - Automatically detects if a local server is running
 * - No configuration required - just run `pnpm dev:web:full`
 */

import { IS_COMMUNITY } from '@runhq/ui/edition/edition';

const LOCAL_SERVER_URL = 'http://localhost:3001';
const HEALTH_CHECK_TIMEOUT = 5000; // 5 seconds (first request through proxy can be slow)

export interface LocalDevStatus {
  isAvailable: boolean;
  url: string;
  version?: string;
  proxyWsUrl?: string;
  error?: string;
}

/**
 * Check if the local server is available.
 * Returns quickly if not available (no blocking the UI).
 */
export async function checkLocalServer(): Promise<LocalDevStatus> {
  // Only check in development mode (hostname-based since import.meta.env.DEV is unreliable)
  if (!isDevMode()) {
    return { isAvailable: false, url: LOCAL_SERVER_URL, error: 'Not in dev mode' };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT);

    const response = await fetch(`${LOCAL_SERVER_URL}/health`, {
      method: 'GET',
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      return {
        isAvailable: false,
        url: LOCAL_SERVER_URL,
        error: `Health check failed: ${response.status}`,
      };
    }

    const data = await response.json();

    if (data.status !== 'ok') {
      return {
        isAvailable: false,
        url: LOCAL_SERVER_URL,
        error: `Server not healthy: ${data.status}`,
      };
    }

    return {
      isAvailable: true,
      url: LOCAL_SERVER_URL,
      version: data.version,
      proxyWsUrl: data.proxyWsUrl,
    };
  } catch (err) {
    // Network error, timeout, or server not running - all expected in production
    const message = err instanceof Error ? err.message : String(err);
    return {
      isAvailable: false,
      url: LOCAL_SERVER_URL,
      error: message.includes('abort') ? 'Timeout' : message,
    };
  }
}

/**
 * Returns true if we're in a local development environment.
 * Uses hostname check as import.meta.env.DEV is unreliable in production builds.
 */
export function isDevMode(): boolean {
  // Community is served by its own server: there is no separate dev server to look for (and a probe would reach
  // whatever else listens on localhost:3001).
  if (IS_COMMUNITY) return false;
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

export { LOCAL_SERVER_URL };
