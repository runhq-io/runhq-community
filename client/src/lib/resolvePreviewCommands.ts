import type { AgentConfig, Channel, PreviewStartupEntry } from '@runhq/server-protocol';

export interface ResolvedPreviewCommand {
  id: string;
  name?: string;
  command: string;
}

/**
 * Client mirror of `server/src/services/resolvePreviewCommands`.
 *
 * Kept in sync by convention — the two implementations must behave the same for
 * rendering (client) to agree with spawning (server) about which commands exist.
 * The legacy id scheme (`legacy:<channelId>`) must match exactly.
 *
 * If you change this file, you MUST update the server mirror in lockstep.
 */
export function resolvePreviewCommands(
  channelId: string,
  agentConfig: Pick<AgentConfig, 'previewStartCommand' | 'previewStartCommands'> | null | undefined,
): ResolvedPreviewCommand[] {
  if (!agentConfig) return [];

  const arr = agentConfig.previewStartCommands;
  if (Array.isArray(arr) && arr.length > 0) {
    const filtered: ResolvedPreviewCommand[] = [];
    for (const entry of arr) {
      if (!entry || typeof entry.command !== 'string') continue;
      if (entry.command.trim() === '') continue;
      const resolved: ResolvedPreviewCommand = { id: entry.id, command: entry.command };
      if (entry.name) resolved.name = entry.name;
      filtered.push(resolved);
    }
    if (filtered.length > 0) return filtered;
  }

  const legacy = (agentConfig.previewStartCommand ?? '').trim();
  if (legacy !== '') {
    return [{ id: legacyCommandId(channelId), command: legacy }];
  }

  return [];
}

export function legacyCommandId(channelId: string): string {
  return `legacy:${channelId}`;
}

/**
 * Virtual entry id for a legacy `previewUrl` synthesized into a browser entry.
 * Stable across reloads so settings dirty-checks behave like real entries.
 */
export function legacyBrowserId(channelId: string): string {
  return `legacy-browser:${channelId}`;
}

/**
 * Resolves the unified list of startup processes for a preview channel.
 *
 * Precedence:
 *   1. `agentConfig.previewStartups` if present and non-empty.
 *   2. Else synthesize from legacy fields, browser entries first:
 *      - `channel.previewUrl` → one browser entry
 *      - `agentConfig.previewStartCommands` → terminal entries (preserve ids)
 *      - else `agentConfig.previewStartCommand` → one terminal entry (legacy id)
 *   3. Else empty.
 *
 * Pure function. Never mutates inputs.
 */
export function resolvePreviewStartups(channel: Channel): PreviewStartupEntry[] {
  const cfg = channel.agentConfig;
  const arr = cfg?.previewStartups;
  if (Array.isArray(arr) && arr.length > 0) return arr.slice();

  const out: PreviewStartupEntry[] = [];

  const url = (channel.previewUrl ?? '').trim();
  if (url !== '') {
    out.push({ id: legacyBrowserId(channel.id), type: 'browser', url });
  }

  const cmds = cfg?.previewStartCommands;
  if (Array.isArray(cmds) && cmds.length > 0) {
    for (const c of cmds) {
      if (!c || typeof c.command !== 'string' || c.command.trim() === '') continue;
      const entry: PreviewStartupEntry = { id: c.id, type: 'terminal', command: c.command };
      if (c.name) entry.name = c.name;
      out.push(entry);
    }
  } else {
    const legacy = (cfg?.previewStartCommand ?? '').trim();
    if (legacy !== '') {
      out.push({ id: legacyCommandId(channel.id), type: 'terminal', command: legacy });
    }
  }

  return out;
}
