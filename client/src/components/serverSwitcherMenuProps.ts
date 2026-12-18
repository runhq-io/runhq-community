/**
 * The server switcher's props: what the sidebar headers (desktop and mobile)
 * hand the switcher, whichever edition's switcher it is — the cloud's
 * ServerSwitcherMenu, or Community's stand-in (one server, nothing to switch).
 */

export interface SwitcherServer {
  id: string;
  name: string;
  iconUrl?: string | null;
  status?: string;
  role?: string;
  updatedAt?: number;
}

export interface ServerSwitcherMenuProps {
  servers: SwitcherServer[];
  activeServerId: string | null;
  activeServerName: string;
  unseenCounts: ReadonlyMap<string, number>;
  recentIds: string[];
  isAdmin: boolean;
  /**
   * `true` when the action menu should expose Leave — shown to everyone in a
   * server context. The owner can't actually leave; the parent's `onLeave`
   * intercepts them and explains why (routing to delete-workspace in settings).
   */
  canLeave: boolean;
  onSelectServer: (id: string) => void;
  onShowAll: () => void;
  onInvite: () => void;
  onCreateProject: () => void;
  onServerSettings: () => void;
  onLeave: () => void;
}
