import { localPortOfBrowserUrl, projectMadePortPublic, projectUsesPort, type Project } from '@runhq/server-protocol';

/**
 * What a web page's Public switch can do, judged by the same rules the
 * workspace's public-preview gate enforces (server PreviewProjectResolver.isPortPublic):
 *
 *  - `not-local`: the address is not on this machine, so it names no port to share;
 *  - `blocked`: another project on this workspace uses the same port without making it public —
 *    the workspace can't tell whose page is running there, so it shares neither;
 *  - `ok`: the switch works as shown.
 */
export type PublicPortStatus =
  | { kind: 'not-local' }
  | { kind: 'blocked'; port: number; projectName: string }
  | { kind: 'ok'; port: number };

export function publicPortStatus(url: string, selfProjectId: string, projects: Iterable<Project>): PublicPortStatus {
  const port = localPortOfBrowserUrl(url);
  if (port === null) return { kind: 'not-local' };
  for (const p of projects) {
    if (p.id === selfProjectId) continue;
    if (projectUsesPort(p, port) && !projectMadePortPublic(p, port)) return { kind: 'blocked', port, projectName: p.name };
  }
  return { kind: 'ok', port };
}
