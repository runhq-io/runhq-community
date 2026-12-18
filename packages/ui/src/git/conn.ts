/**
 * Shape of the connected workspace server's request helpers, as the repo and
 * GitHub transports need them — the shared {@link WorkspaceConnection}
 * (api/workspaceConnection.ts), which carries the session (bearer token or
 * Community's cookie + CSRF header) and the machine-routing pin.
 */
import type { WorkspaceConnection, WorkspaceConnectionSource } from '../api/workspaceConnection';

export type RepoConn = WorkspaceConnection;

/** The `connection` namespace of the server bridge, narrowed to what we read. */
export type RepoConnection = WorkspaceConnectionSource;
