/**
 * The Vite plugins only the cloud build adds. RunHQ Community has no cloud and
 * no telemetry, so there are none.
 */
import type { Plugin } from 'vite';

export function cloudPlugins(_env: Record<string, string>): Plugin[] {
  return [];
}
