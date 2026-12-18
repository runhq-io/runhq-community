import type * as http from 'node:http';
import { parsePreviewSubdomain } from './preview-proxy.js';

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '[::1]'
  );
}

export function getLoopbackServerPublicPort(serverPublicUrl: string | null | undefined): number | null {
  if (!serverPublicUrl) return null;

  let url: URL;
  try {
    url = new URL(serverPublicUrl);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!isLoopbackHostname(url.hostname)) return null;

  const port = url.port
    ? Number(url.port)
    : url.protocol === 'https:'
      ? 443
      : 80;

  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export function isOwnLoopbackPreviewHost(args: {
  host: string | undefined;
  previewDomain: string | null | undefined;
  serverPublicUrl: string | null | undefined;
  currentFlyMachineId?: string | null;
}): boolean {
  // Real Fly machines must keep the normal preview-subdomain behavior. This
  // bypass exists for local Docker workspaces, where SERVER_PUBLIC_URL is a
  // host loopback port mapped to the container's control server.
  if (args.currentFlyMachineId) return false;

  const publicPort = getLoopbackServerPublicPort(args.serverPublicUrl);
  if (!publicPort) return false;

  const parsed = parsePreviewSubdomain(args.host, args.previewDomain);
  return !!parsed && !parsed.legacy && parsed.port === publicPort;
}

export function rewriteOwnLoopbackPreviewHost(
  req: http.IncomingMessage,
  actualServerPort: number,
  previewDomain: string | null | undefined,
  serverPublicUrl: string | null | undefined,
  currentFlyMachineId: string | null | undefined = process.env.FLY_MACHINE_ID,
): boolean {
  if (!isOwnLoopbackPreviewHost({
    host: req.headers.host,
    previewDomain,
    serverPublicUrl,
    currentFlyMachineId,
  })) {
    return false;
  }

  req.headers.host = `localhost:${actualServerPort}`;
  return true;
}
