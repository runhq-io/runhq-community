/**
 * The connected workspace server, as a module outside `serverApi` reaches it:
 * where a request goes (`buildUrl`) and what proves who sends it
 * (`getHeaders`).
 *
 * Both come from the connection itself, so every caller asks the workspace
 * the same way whatever the edition: in the cloud the per-workspace bearer
 * token, in Community the browser's session cookie plus the session's CSRF
 * header (serverApi `configureCookieSession`). A caller never builds an
 * `Authorization` header or reads the token: Community has none, and a check
 * for one is a check that Community never passes.
 *
 * `buildUrl`/`getHeaders` also carry the machine-routing pin (`fly_instance_id`
 * / `fly-force-instance-id`), so a request lands on the same machine as the
 * rest of the app.
 */
import { serverBridge } from './bridge';

export interface WorkspaceConnection {
  buildUrl: (path: string) => string;
  getHeaders: (contentType?: string) => Record<string, string>;
}

/** The `connection` namespace of the server bridge, narrowed to what is read here. */
export interface WorkspaceConnectionSource extends WorkspaceConnection {
  serverUrl?: string | null;
  /** Whether requests can be signed: an address and a session (token or cookie). */
  hasSession?: () => boolean;
  /** Older bridges (and test fakes) that predate `hasSession`. */
  getToken?: () => string | null | undefined;
}

/** Whether `source` has a server to ask and a session to ask it with. */
export function isSignedConnection(source: Partial<WorkspaceConnectionSource> | null | undefined): source is WorkspaceConnectionSource {
  if (!source?.serverUrl || typeof source.buildUrl !== 'function' || typeof source.getHeaders !== 'function') return false;
  if (typeof source.hasSession === 'function') return source.hasSession();
  return !!source.getToken?.();
}

/**
 * The connected workspace, or null while there is none (no address yet, or no
 * session to sign requests with).
 */
export function workspaceConnection(): WorkspaceConnection | null {
  const source = serverBridge()?.connection as Partial<WorkspaceConnectionSource> | undefined;
  if (!isSignedConnection(source)) return null;
  return {
    buildUrl: (path: string) => source.buildUrl(path),
    getHeaders: (contentType?: string) => source.getHeaders(contentType),
  };
}
