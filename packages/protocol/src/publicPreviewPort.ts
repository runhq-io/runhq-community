/**
 * Which local port a project's web page names, and whether a project claims or
 * made public a port — the one reading the workspace's public-preview gate
 * (server PreviewProjectResolver.isPortPublic) and the settings UI share, so
 * what the switch shows is what the server enforces.
 */
import type { Project } from './index.js';

/**
 * The local port a browser tab's address names: a bare port, or an http(s)
 * address on `localhost` / `127.0.0.1` (port 80 when none is written — exactly
 * how the client builds the link, @runhq/ui parsePreviewPort). Anything else (an outside site, another scheme)
 * names no local port, so it can never make one public.
 */
export function localPortOfBrowserUrl(url: string | null | undefined): number | null {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return validPort(Number(trimmed));
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z\d+\-.]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') return null;
  return parsed.port ? validPort(Number(parsed.port)) : 80;
}

function validPort(port: number): number | null {
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

type PortClaims = Pick<Project, 'tabs' | 'previewMode' | 'previewBasePort'>;

/** Whether a project lays claim to a local port: its pinned single-preview port, or any browser tab's address. */
export function projectUsesPort(p: PortClaims, port: number): boolean {
  if (p.previewMode === 'slot' && p.previewBasePort != null && p.previewBasePort === port) return true;
  return (p.tabs ?? []).some((tab) => tab.type === 'browser' && localPortOfBrowserUrl(tab.url) === port);
}

/** Whether a project has switched Public on for a web page on this local port. */
export function projectMadePortPublic(p: Pick<Project, 'tabs'>, port: number): boolean {
  return (p.tabs ?? []).some(
    (tab) => tab.type === 'browser' && tab.public === true && localPortOfBrowserUrl(tab.url) === port,
  );
}
