import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAgentStore, protectAgentReorder } from '@runhq/ui';
import { useChannelStore, useSelectedChannelId, usePreviousChannelId } from '@runhq/ui';
import { orderProjects } from '@runhq/ui';
import { useProjectToolCounts } from '@/hooks/useToolCounts';
import { useConnectionStore, useIsAdmin, useIsOwner, useHasPermission, useTabStore } from '@runhq/ui';
import {
  useChatDockStore, DEFAULT_SELECTION, LIBRARY_SELECTION, DEFAULT_STRIP_TOOLS,
  type PaneSelection, type ToolId,
} from '@runhq/ui';
import { useUserDirectoryStore, useNotificationsStore } from '@runhq/ui';
import { useServerStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useConnectedUsers } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';
import { CONSOLE_URL } from '@/lib/env';
import { openAdminConsoleTab, useCreditBalanceOnConnect } from './cloudAccount';
import { todoStatusRank } from '@runhq/server-protocol';
import { AvatarStack } from './Avatar';
import { InviteMemberModal } from './InviteMemberModal';
import { CreateServerModal } from './CreateServerModal';
import { MfaEnforcementBanner } from './MfaEnforcementBanner';
import { useIsMobile } from '../hooks/useIsMobile';
import { ShellChromeProvider, useShellChromeHost } from './shell/shellChrome';
import { buildServerDashboardPath, buildServerHomePath, buildServerSettingsPath, buildTabPath, buildToolLibraryPath, isServerDashboardPath, isServerReportsPath, isServerSettingsPath, parseServerHomeSection, type ServerHomeSection } from '../pages/serverPath';
import { useServerHomeNav } from '../pages/useServerHomeNav';
import { useServerStatusStore, useRunningDeploys, runningDeploysStatus } from '@runhq/ui';
import { useTranslation } from 'react-i18next';
import { ProcessManagerModal } from './ProcessManagerModal';
import {
  NewAgentModal,
  NewAgentEntityModal,
  DeleteAgentConfirmModal,
  RestartServerConfirmModal,
  LeaveServerConfirmModal,
  OwnerCannotLeaveModal,
  NewChannelModal,
} from './sidebar/SidebarModals';
import { NewProjectModal } from './build/NewProjectModal';
import { CREATE_PROJECT_EVENT, DEFAULT_NEW_PROJECT_MODE, newProjectModeOf, type NewProjectMode } from './build/createProjectEvent';
import { MigrateHostModal } from './server/MigrateHostModal';
import { useProjectStore } from '@runhq/ui';
import { useAgentEntityStore } from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { useJobStore } from '@runhq/ui';
import { useJobPromptFocusStore } from '../stores/jobPromptFocusStore';
import { useWorkflowRunControlStore } from '@/stores/workflowRunControlStore';
import { useJobMergeControlStore } from '@/stores/jobMergeControlStore';
import { setPanelCollapsed, usePanelCollapsed } from '@/stores/collapsiblePanels';
import { resolveProjectIdForShortcut, findTodoChannelForProject, buildProjectJobNavOrder, resolveJobActionShortcut, resolveJobCycleShortcut, isArchiveJobShortcut } from './Layout.shortcut-helpers';
import { isTextEditingKeyEvent, isTerminalKeyEvent } from '../lib/textEditingTarget';
import { isMacPlatform } from './terminalSearch';
import { routeToAgent } from './routeToAgent';
import { useUnreadStore } from '@runhq/ui';
import { NotificationBell } from './notifications/NotificationBell';
import { AgentApprovalsInbox } from './agentApprovals/AgentApprovalsInbox';
import { ProjectNavbar } from './navbar/ProjectNavbar';
import { ServerRail } from './shell/ServerRail';
import { useServerActivity } from './shell/useServerActivity';
import { MobileDrawerHeader } from './shell/MobileDrawerHeader';
import { ChannelPane } from './shell/ChannelPane';
import { ProjectSwitcherMenu } from './shell/ProjectSwitcherMenu';
import { usePreviousProjectShortcut } from './shell/usePreviousProjectShortcut';
import { useRailServerSelect } from './shell/useRailServerSelect';
import { isHomeSectionOffered } from './shell/homeSections';
import { HomeNavPane } from './shell/HomeNavPane';
import { describeHomeSection } from './shell/homeSections';
import { SERVER_DASHBOARD, SERVER_REPORTS } from './shell/serverDashboard';
import { ChatDock } from './chat/dock/ChatDock';
import { ChatDockButton } from './chat/dock/ChatDockButton';
import { ProfileFooter } from './ProfileFooter';
import { SECONDARY_BUTTON } from './users/crmControls';
import { useChatAgentShortcut } from './chat/dock/useChatAgentShortcut';
import { useAssistantClientTools } from './chat/assistant/useAssistantClientTools';
import { getRecentServerIds, pushRecentServer } from '@/lib/recentServers';
import { leaveServer as leaveCloudServer } from '@/lib/serversApi';
import { reorderServers, shareServerList } from '@/lib/serverListSync';
import { createProjectMaybeLinkRepo } from '@/lib/createProjectWithRepo';
import { createLinkableGithubRepo } from '@/lib/createGithubRepo';
import { createMyRepo, fetchMyRepos, linkProjectRepo } from '@/api/githubApi';
import {
  Settings,
  Plus,
  UserPlus,
  ChevronUp,
  ChevronDown,
  LogOut,
  Eye,
  AlertCircle,
  CheckCircle,
  Loader,
  Loader2,
  Lock,
  Hash as HashIcon,
  MessageSquare,
  ArrowRightLeft,
  Bot,
  Archive,
  Trash2,
} from 'lucide-react';
import { isUserFacingServer } from '@runhq/ui/lib/serverKinds';
import { appHost } from '@/lib/appHost';
import { nextRailServerId, signalShellReady, usePendingServerView, useServerCycle } from '@/desktop/serverViews';
import { useThisComputerMoveAtLaunch } from './computers/thisComputerMoveAtLaunch';

// Status icon components for compact display
type StatusIconType = 'monitoring' | 'needs_help' | 'working' | 'done';

const STATUS_ICONS: Record<StatusIconType, { icon: React.ReactNode; color: string; selectedColor: string; title: string }> = {
  monitoring: {
    icon: <Eye className="w-3.5 h-3.5" />,
    color: 'text-purple-400',
    selectedColor: 'text-purple-200',
    title: 'Monitoring',
  },
  needs_help: {
    icon: <AlertCircle className="w-3.5 h-3.5" />,
    color: 'text-amber-400',
    selectedColor: 'text-amber-200',
    title: 'Needs help',
  },
  working: {
    icon: <Loader className="w-3.5 h-3.5 animate-spin" />,
    color: 'text-green-400',
    selectedColor: 'text-green-200',
    title: 'Working',
  },
  done: {
    icon: <CheckCircle className="w-3.5 h-3.5" />,
    color: 'text-blue-400',
    selectedColor: 'text-blue-200',
    title: 'Done',
  },
};

// Small status badge icons for overlay on avatar (half-size)
const STATUS_BADGE_ICONS: Record<StatusIconType, React.ReactNode> = {
  monitoring: <Eye className="w-2 h-2" />,
  needs_help: <AlertCircle className="w-2 h-2" />,
  working: <Loader className="w-2 h-2 animate-spin" />,
  done: <CheckCircle className="w-2 h-2" />,
};

// Helper to get status icon for agents
function getAgentStatusIcon(status: string, _currentNodeType?: string | null, isObserving?: boolean): StatusIconType | null {
  // Show monitoring icon when agent is in monitoring mode
  if (isObserving) {
    return 'monitoring';
  }

  switch (status) {
    case 'working':
      return 'working';
    case 'needs_help':
      return 'needs_help';
    case 'completed':
      return 'done';
    default:
      return null; // Don't show icon for idle
  }
}

interface LayoutProps {
  children: React.ReactNode;
}


export const Layout: React.FC<LayoutProps> = ({ children }) => {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  // Inside the RunHQ app the app's own drawer is
  // the server and project navigation, so the shell drops its server rail,
  // channel pane and drawer, and keeps the project's top bar, tools strip and
  // tool content — the web UI the app is there to show. Fixed for the page's
  // life: the handshake is injected before any script runs.
  const host = appHost();
  const embedded = host !== null;
  // A view on screen may take the top bar away on a phone — an open job, whose
  // own header carries the way back. See shell/shellChrome. (Server settings
  // drop the bar on desktop too — `serverSettingsFullBleed` below.)
  const shellChrome = useShellChromeHost();
  const viewClaimsNoBar = isMobile && shellChrome.barHidden;
  // The middle column (channel pane / hub nav) folded away by its own "Hide
  // sidebar" button — a persisted working-style preference. Desktop only: on
  // mobile the column is the drawer, dismissed by its own means.
  const sidebarCollapsed = usePanelCollapsed('shell-sidebar');
  const collapseSidebar = useCallback(() => setPanelCollapsed('shell-sidebar', true), []);
  const expandSidebar = useCallback(() => setPanelCollapsed('shell-sidebar', false), []);
  const { t } = useTranslation();
  const { t: tSettings } = useTranslation('settings');
  const { serverId: routeServerId } = useParams<{ serverId: string }>();
  const locationPathname = useLocation().pathname;


  // App store
  const currentPage = useAppStore((state) => state.currentPage);
  const setCurrentPage = useAppStore((state) => state.setCurrentPage);
  const setServerSettingsTab = useAppStore((state) => state.setServerSettingsTab);
  const showInviteModal = useAppStore((state) => state.showInviteModal);
  const setShowInviteModal = useAppStore((state) => state.setShowInviteModal);
  // Selected project drives the top navbar (replaces the desktop sidebar).
  const navbarProjectId = useProjectStore((state) => state.selectedProjectId);
  // Connection store
  // Connection store: the fields this shell shows, by selector, and actions
  // without subscribing — read whole, every write to the store (each socket
  // detail) re-drew the shell and everything inside it.
  const { serverId, connectionServerName, isConnected, isConnecting, switching, switchingStatus, connectionError } = useConnectionStore(useShallow((s) => ({
    serverId: s.serverId,
    connectionServerName: s.serverName,
    isConnected: s.connected,
    isConnecting: s.connecting,
    switching: s.switching,
    switchingStatus: s.switchingStatus,
    connectionError: s.error,
  })));
  const { disconnect, connect, setSwitching, setSwitchingStatus, setError: setConnectionError } = useConnectionStore.getState();
  const isAdmin = useIsAdmin();
  const isOwner = useIsOwner();
  // Raw ownership flag (excludes local-dev god-mode) — this is what the server
  // enforces for leaving, so the owner-can't-leave gate must key off it, not
  // useIsOwner(), or non-owner local-dev users would be wrongly blocked.
  const isServerOwner = useConnectionStore((s) => s.isOwner);

  // The target server ID: use route param (available immediately) with fallback to connected serverId
  const targetServerId = routeServerId || serverId;
  // Whether we're loading/connecting to a server (route says we should be on a server, but not yet connected)
  const isServerLoading = !!routeServerId && (!isConnected || serverId !== routeServerId) && !connectionError;

  // The global Home hub, as the rail's top square addresses it. The hub's
  // content is cloud-wide but its URL still hangs off a server, so without one
  // there is nothing to link to and the square goes inert.
  const homeHref = targetServerId ? buildServerHomePath(targetServerId) : null;
  // The hub section on screen, or null anywhere else. On the hub the shell
  // swaps the project channel pane for the hub's own nav (`HomeNavPane`) and
  // names the section in the top bar — Home is the account above every
  // server, so a project's channel list beside it framed it as a sub-page of
  // whichever project happened to be selected.
  const homeSection = targetServerId ? parseServerHomeSection(targetServerId, locationPathname) : null;
  const isHomeActive = homeSection !== null;
  // The Server Dashboard (/server/:id/dashboard) is the server's own page, not
  // a project's: the pane's dashboard row is the active one and the top bar
  // names the page, the way it names a hub section, instead of showing the
  // selected project's tool strip over content that is not that project's.
  const atServerDashboard = !!targetServerId && isServerDashboardPath(targetServerId, locationPathname);
  // The server-wide Reports is the server's too, so it is named the same way.
  const atServerReports = !!targetServerId && isServerReportsPath(targetServerId, locationPathname);
  // Server settings (/server/:id/settings) govern the whole server, not any
  // one project, so on desktop the page takes everything right of the server
  // rail: no project channel pane beside it and no project top bar over it —
  // its own rail carries the title and the way back. Mobile keeps its bar:
  // there it holds the drawer toggle, the only way to another server.
  const serverSettingsFullBleed = !isMobile && !!targetServerId && isServerSettingsPath(targetServerId, locationPathname);
  const navbarHeading = homeSection
    ? describeHomeSection(homeSection, tSettings)
    : atServerDashboard ? SERVER_DASHBOARD
    : atServerReports ? SERVER_REPORTS : undefined;
  const navbarHidden = viewClaimsNoBar || serverSettingsFullBleed;
  const goHomeSection = (section: ServerHomeSection) => {
    if (targetServerId) navigate(buildServerHomePath(targetServerId, section));
  };

  // Agent store (legacy — used for agent CRUD, will migrate to channelStore)
  const agents = useAgentStore((state) => state.agents);
  const deleteAgent = useAgentStore((state) => state.deleteAgent);
  const createAgent = useAgentStore((state) => state.createAgent);
  const clearAgents = useAgentStore((state) => state.clearAll);
  const startAgent = useAgentStore((state) => state.startAgent);
  const stopAgent = useAgentStore((state) => state.stopAgent);

  // Redesign stores
  const clearProjects = useProjectStore((state) => state.clearAll);
  const clearAgentEntities = useAgentEntityStore((state) => state.clearAll);
  const clearTodos = useTodoStore((state) => state.clearAll);
  const clearSessions = useJobStore((state) => state.clearAll);

  const unifiedDeleteChannel = useChannelStore((state) => state.deleteChannel);

  // Unified channel store — single source of truth for selection
  const selectedChannelId = useSelectedChannelId();
  const previousChannelId = usePreviousChannelId();
  const selectChannel = useChannelStore((state) => state.selectChannel);
  const unifiedCreateChannel = useChannelStore((state) => state.createChannel);
  const chatMessages = useChannelStore((state) => state.chatMessages);

  // Auth store (for web client)
  const authUser = useAuthStore((state) => state.user);
  const authToken = useAuthStore((state) => state.token);

  // Presence store — real-time connected users with channel focus
  const connectedUsers = useConnectedUsers();

  // Send focus update to server when selected channel/session changes (or when WS connects)
  const selectedJobId = useJobStore((s) => s.selectedJobId);
  useEffect(() => {
    if (isConnected && window.server?.presence?.setFocus) {
      window.server.presence.setFocus(selectedChannelId, selectedJobId);
    }
  }, [selectedChannelId, selectedJobId, isConnected]);

  // Derive human users per channel from presence focus data + ensure current user on selected channel
  const channelHumanUsers = useMemo(() => {
    const map = new Map<string, { userId: string; userName: string }[]>();
    for (const user of connectedUsers) {
      if (user.focusedChannelId) {
        const existing = map.get(user.focusedChannelId) || [];
        existing.push({ userId: user.userId, userName: user.name });
        map.set(user.focusedChannelId, existing);
      }
    }

    // Always show current user's avatar on their selected channel (instant, no server round-trip needed)
    if (authUser && selectedChannelId) {
      const currentUserId = authUser.id;
      const currentUserName = authUser.username || authUser.name;
      const selectedUsers = map.get(selectedChannelId) || [];
      if (!selectedUsers.some(u => u.userId === currentUserId || u.userName === currentUserName)) {
        selectedUsers.unshift({ userId: currentUserId, userName: currentUserName });
        map.set(selectedChannelId, selectedUsers);
      }
    }

    return map;
  }, [connectedUsers, authUser, selectedChannelId]);

  // Unified channel creation modal. Opened from the channel pane's "+" on the
  // CHAT group, which is why it is scoped to a project.
  const [isNewChannelModalOpen, setIsNewChannelModalOpen] = useState(false);
  const [newChannelName, setNewChannelName] = useState('');
  const [newChannelDescription, setNewChannelDescription] = useState('');
  // Starts PRIVATE, deliberately. Before the pane wired this control up, the
  // dialog rendered a dead switch and creation hard-coded `isPrivate: true`, so
  // every channel anyone ever made here was private. Making the switch real
  // while defaulting it off would have silently widened visibility on every
  // future channel — a security-relevant change nobody asked for. Opening a
  // channel to the whole server is now an explicit choice the creator makes.
  const [newChannelPrivate, setNewChannelPrivate] = useState(true);
  const [newChannelType, setNewChannelType] = useState<'agent' | 'chat'>('chat');
  /** The project the new channel belongs to — chat channels are project-scoped. */
  const [newChannelProjectId, setNewChannelProjectId] = useState<string | null>(null);
  const [isCreatingChannel, setIsCreatingChannel] = useState(false);
  const [createChannelError, setCreateChannelError] = useState<string | null>(null);


  // Server store
  const currentServerId = useServerStore((state) => state.currentServerId);
  const cloudServers = useServerStore((state) => state.cloudServers);
  const selectServer = useServerStore((state) => state.selectServer);
  const renameCloudServer = useServerStore((state) => state.renameCloudServer);

  // Derive computed values with useMemo
  const serverList = useMemo(() =>
    Array.from(cloudServers.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    [cloudServers]
  );

  // Cloud user state
  const [cloudUser, setCloudUser] = useState<{ id: string; email: string; username?: string; name: string; picture?: string; isAdmin?: boolean } | null>(null);

  // Web servers (fetched from API for server squares)

  // UI state
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const [showCreateServerModal, setShowCreateServerModal] = useState(false);
  // Per-server unread badges for the rail — the SAME unread notifications the
  // bell counts, grouped by server, so the badges always sum to the bell.
  // (The rail used to count the server's whole task-activity feed since a
  // localStorage "seen" stamp, which nothing advanced: "99+" on every server
  // while the bell said 13.)
  const serverUnseenCounts = useNotificationsStore((s) => s.unreadByServer);
  // Inside a server, the bell is that server's inbox — the same count as its
  // rail square, opening on its notifications. The Home hub is every server's.
  const bellServerName = cloudServers.get(targetServerId ?? '')?.name || (serverId === targetServerId ? connectionServerName : null) || null;
  const bellServer = useMemo(
    () => (targetServerId && !isHomeActive && bellServerName ? { id: targetServerId, name: bellServerName } : null),
    [targetServerId, isHomeActive, bellServerName],
  );
  // The rail's live badges (online / deploying / jobs running). Only the
  // desktop rail shows them, so only it polls.
  const serverActivity = useServerActivity(!isMobile && !embedded);

  // Mobile drawer state (shared via appStore so content views can open it)
  const mobileDrawerOpen = useAppStore((state) => state.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((state) => state.setMobileDrawerOpen);

  // Close mobile drawer when selecting an item
  const closeMobileDrawer = useCallback(() => {
    if (isMobile) setMobileDrawerOpen(false);
  }, [isMobile, setMobileDrawerOpen]);

  // Preview agent during Ctrl+Tab cycling (don't load until Ctrl released)
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [editingServerName, setEditingServerName] = useState('');

  // Server restart / leave flows (driven from the server rail's context menu)
  const [restartingServerId, setRestartingServerId] = useState<string | null>(null);
  const [restartConfirmServerId, setRestartConfirmServerId] = useState<string | null>(null);
  // A restart can fail because the machine's Fly volume is pinned to a host with
  // no capacity (`code: 'host_capacity'`). That is unrecoverable by restarting, so
  // instead of surfacing an error we open the host-migration flow.
  const [migrateHostServerId, setMigrateHostServerId] = useState<string | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [deleteConfirmAgentId, setDeleteConfirmAgentId] = useState<string | null>(null);

  // New agent modal state
  const [isNewAgentModalOpen, setIsNewAgentModalOpen] = useState(false);
  const [newAgentDescription, setNewAgentDescription] = useState('');
  const newAgentRuntime = 'peonbot' as const;
  const [isCreatingAgent, setIsCreatingAgent] = useState(false);
  const [createAgentError, setCreateAgentError] = useState<string | null>(null);
  const newAgentInputRef = useRef<HTMLTextAreaElement>(null);

  const userMenuRef = useRef<HTMLDivElement>(null);
  /**
   * The chat sidebar's host — a `display: contents` wrapper, so it adds a
   * place to ask "is the cursor inside the chat?" (the Ctrl+Shift+L shortcut)
   * without adding a box to the layout the sidebar sits in.
   */
  const chatDockHostRef = useRef<HTMLDivElement>(null);
  // System usage / server version / provider / update state moved to serverStatusStore
  // so the Dashboard top-row card and the sidebar Dashboard-button mini indicator can read
  // the same data without prop-drilling across the Layout/ServerPage boundary.
  const setSystemUsage = useServerStatusStore((s) => s.setSystemUsage);
  const setServerProvider = useServerStatusStore((s) => s.setServerProvider);
  const setServerVersion = useServerStatusStore((s) => s.setServerVersion);
  const applyServerInfo = useServerStatusStore((s) => s.applyServerInfo);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);
  // Pre-session selection is now stored in sessionStore for cross-component access

  // Category UI state
  const [createInCategoryId, setCreateInCategoryId] = useState<string | null>(null);

  // New Project / Agent Entity modal state (replaces native prompt)
  const [isNewProjectModalOpen, setIsNewProjectModalOpen] = useState(false);
  // Which path the New Project modal opens on — describe-it by default; entry
  // points like the getting-started panel and the dashboard empty state
  // pre-pick GitHub/blank.
  const [newProjectInitialMode, setNewProjectInitialMode] = useState<NewProjectMode>(DEFAULT_NEW_PROJECT_MODE);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [isNewAgentEntityModalOpen, setIsNewAgentEntityModalOpen] = useState(false);
  const [isCreatingAgentEntity, setIsCreatingAgentEntity] = useState(false);
  // Process Manager modal lives in appStore so the Dashboard system-usage card
  // can open it from outside Layout. Modal is still mounted here.
  const isProcessManagerOpen = useAppStore((s) => s.isProcessManagerOpen);
  const setProcessManagerOpen = useAppStore((s) => s.setProcessManagerOpen);

  // Keep workspace-scoped lists in sync when switching servers.
  const clearWorkspaceScopedStores = useCallback(() => {
    clearAgents();
    clearProjects();
    clearAgentEntities();
    clearTodos();
    clearSessions();
  }, [clearAgents, clearProjects, clearAgentEntities, clearTodos, clearSessions]);

  // The account's credit balance, read when a workspace connects. Agents,
  // categories, channels, projects, etc. are hydrated in ServerPage.tsx from the
  // batch /init response — fetching them here too would race with init() and briefly
  // flash stale data from the previous server's WS connection.
  useCreditBalanceOnConnect(isConnected, serverId);

  // Fetch cloud servers from cloud API and sync with connection
  const fetchCloudServers = useServerStore((state) => state.fetchCloudServers);
  const setCurrentServerId = useServerStore((state) => state.setCurrentServerId);

  useEffect(() => {
    // Fetch cloud servers
    fetchCloudServers();
  }, [fetchCloudServers]);

  // Watch for connection errors during server switching - when auth fails asynchronously
  useEffect(() => {
    if (switching && connectionError) {
      // Error occurred during switch - modal will show error state automatically
      // since we render based on connectionError
      console.log('[Layout] Connection error during switch:', connectionError);
    }
  }, [switching, connectionError]);

  // Fetch cloud user on mount (Electron uses window.server, web uses authStore)
  useEffect(() => {
    window.server?.cloud?.getAuthState?.().then((state) => {
      if (state?.user) {
        setCloudUser(state.user);
      }
    });
  }, []);

  // Sync authStore user to cloudUser for web client
  useEffect(() => {
    if (authUser) {
      setCloudUser({ id: authUser.id, email: authUser.email, username: authUser.username, name: authUser.name, picture: authUser.avatarUrl, isAdmin: authUser.isAdmin });
    }
  }, [authUser]);

  // On connect the rail's dot for THIS server is known without a round trip;
  // the list itself is re-fetched only when it is older than 30 s (a switch
  // does not change it, and the call is 0.85 s + 71 KB on the cloud API).
  const markMachineRunning = useServerStore((state) => state.markMachineRunning);
  useEffect(() => {
    if (isConnected) {
      if (serverId) markMachineRunning(serverId);
      fetchCloudServers({ ifOlderThanMs: 30_000 });
    }
  }, [isConnected, serverId, fetchCloudServers, markMachineRunning]);

  // Listen for getting-started panel actions (dispatched from ServerPage)
  useEffect(() => {
    const onCreateProject = (e: Event) => {
      setNewProjectInitialMode(newProjectModeOf(e));
      setIsNewProjectModalOpen(true);
    };
    const onCreateAgent = () => setIsNewAgentEntityModalOpen(true);
    const onInviteMember = () => setShowInviteModal(true);
    const onLeaveServer = () => {
      if (!serverId) return;
      // The owner can't leave (server-enforced). Explain it instead of failing
      // silently, and point them at the delete-workspace path in settings.
      if (isServerOwner) { setShowOwnerCannotLeave(true); return; }
      setLeaveConfirmServerId(serverId);
    };
    window.addEventListener(CREATE_PROJECT_EVENT, onCreateProject);
    window.addEventListener('runhq:create-agent', onCreateAgent);
    window.addEventListener('runhq:invite-member', onInviteMember);
    window.addEventListener('runhq:leave-server', onLeaveServer);
    return () => {
      window.removeEventListener(CREATE_PROJECT_EVENT, onCreateProject);
      window.removeEventListener('runhq:create-agent', onCreateAgent);
      window.removeEventListener('runhq:invite-member', onInviteMember);
      window.removeEventListener('runhq:leave-server', onLeaveServer);
    };
  }, [setShowInviteModal, serverId, isServerOwner]);

  // Sort servers by saved order
  const sortedWebServers = useMemo(() => {
    const list = serverList
      .filter(p => isUserFacingServer(p))
      .map(p => ({
        id: p.id,
        name: p.name,
        status: p.machineState || p.serverStatus || 'unknown',
        memberCount: p.memberCount || 1,
        iconUrl: p.iconUrl || null,
        role: p.role || null,
        deploymentType: p.deploymentType ?? null,
        computerName: p.computer?.name ?? null,
      }));
    // Use API sortOrder from server data. The optimistic post-drag order now
    // lives in ServerRail, which owns the drag and applies its own order on top
    // of this list until the persisted sortOrder comes back.
    const serverMap = new Map(serverList.map(p => [p.id, p]));
    const hasSortOrder = list.some(ws => serverMap.get(ws.id)?.sortOrder != null);
    if (hasSortOrder) {
      return [...list].sort((a, b) => {
        const aOrder = serverMap.get(a.id)?.sortOrder ?? Infinity;
        const bOrder = serverMap.get(b.id)?.sortOrder ?? Infinity;
        return aOrder - bOrder;
      });
    }
    return list;
  }, [serverList]);

  // ---------------------------------------------------------------------
  // Shell: the server rail + the channel pane.
  // ---------------------------------------------------------------------

  // Navigation handlers shared with the Dashboard — the pane's rows open
  // projects through `onOpenProject`, the strip through `onOpenSelection`.
  const shellNav = useServerHomeNav(targetServerId);

  // What the selected project has selected — the strip's lit tab. Referentially
  // stable: `layouts[pid].selection` is the stored object and DEFAULT_SELECTION
  // is a module constant, so this never yields a fresh object.
  const navbarSelection = useTabStore((s) =>
    navbarProjectId ? (s.layouts[navbarProjectId]?.selection ?? DEFAULT_SELECTION) : DEFAULT_SELECTION,
  );

  // EVERY project of the server, in the USER'S order (`sortOrder`, the one
  // they arrange on the Dashboard grid) — the pane lists each as one row.
  // Deliberately not by last visit: a sidebar that reorders itself whenever
  // you open a project is a sidebar you cannot learn (see orderProjects).
  const projectsMap = useProjectStore((state) => state.projects);
  const paneProjects = useMemo(() => orderProjects(projectsMap), [projectsMap]);
  const paneProjectIds = useMemo(() => paneProjects.map((p) => p.id), [paneProjects]);

  // Each project's tool counts — today only Jobs': what is running, and what
  // is waiting to be merged. Shown on the pane's project rows and on the top
  // bar's tool strip alike.
  const paneToolCounts = useProjectToolCounts(paneProjectIds);
  const tabLayouts = useTabStore((s) => s.layouts);
  // The pane's Server Dashboard row: a navigation like any row's, and on
  // mobile a departure from the drawer like any row's.
  const paneDashboard = useMemo(
    () => ({
      active: atServerDashboard,
      onOpen: () => {
        if (targetServerId) navigate(buildServerDashboardPath(targetServerId));
        closeMobileDrawer();
      },
    }),
    [atServerDashboard, targetServerId, navigate, closeMobileDrawer],
  );
  const handleReorderStripTabs = useCallback((projectId: string, tabs: ToolId[]) => useTabStore.getState().reorderStripTabs(projectId, tabs), []);
  const handleShowTab = useCallback((projectId: string, tab: ToolId) => useTabStore.getState().showTab(projectId, tab), []);
  const handleHideTab = useCallback((projectId: string, tab: ToolId) => useTabStore.getState().hideTab(projectId, tab), []);
  const paneHeader = useMemo(
    () => ({ serverName: connectionServerName || cloudServers.get(targetServerId ?? '')?.name || null, isAdmin }),
    [connectionServerName, cloudServers, targetServerId, isAdmin],
  );

  // The same permission the API enforces on channel create/delete
  // (`manage_channel`, server/src/http/routes/chat.ts) — including the
  // administrator override `requireServerPermission` applies.
  const canManageChannel = useHasPermission('manage_channel');
  const canManageChannels = isAdmin || canManageChannel;
  // Project order is the SERVER's (POST /tanks/reorder requires
  // `manage_project`), so only holders get the pane's drag-to-reorder.
  const canManageProject = useHasPermission('manage_project');
  const reorderProjects = useProjectStore((s) => s.reorder);
  const handleReorderProjects = useMemo(
    () => (isAdmin || canManageProject ? (ids: string[]) => { void reorderProjects(ids); } : undefined),
    [isAdmin, canManageProject, reorderProjects],
  );

  // A selection in a project — the strip's tabs and its "+".
  const handlePaneSelect = useCallback((projectId: string, selection: PaneSelection) => {
    if (!shellNav) return;
    shellNav.onOpenSelection(projectId, selection);
    closeMobileDrawer();
  }, [shellNav, closeMobileDrawer]);
  // A pane row: the project, where it was left.
  const handleOpenProject = useCallback((projectId: string) => {
    shellNav?.onOpenProject(projectId);
    closeMobileDrawer();
  }, [shellNav, closeMobileDrawer]);
  // The project row's menu: its Settings.
  const handleOpenProjectSettings = useCallback(
    (projectId: string) => handlePaneSelect(projectId, { kind: 'tab', tab: 'settings' }),
    [handlePaneSelect],
  );

  // The gear on the top bar's project menu: the manage-projects page (server
  // settings › Projects), by URL. The in-memory `serverSettingsTab` is
  // cleared first, as the server menu's "Server settings" does — it wins
  // over the URL when the page mounts. This bar stays up OVER the settings
  // page, so the link may well arrive while the page is already open on
  // another section; the page follows its URL after mount for exactly that.
  const handleManageProjects = useCallback(() => {
    if (!targetServerId) return;
    setServerSettingsTab(null);
    navigate(buildServerSettingsPath(targetServerId, 'projects'));
  }, [targetServerId, setServerSettingsTab, navigate]);

  // "New project" on that menu: the manage page, with the create modal open
  // over it — the same modal every other entry point opens, in its default
  // (describe-it) mode, so closing it leaves the user on the list of projects
  // the new one will join.
  const handleCreateProjectFromSwitcher = useCallback(() => {
    handleManageProjects();
    setNewProjectInitialMode(DEFAULT_NEW_PROJECT_MODE);
    setIsNewProjectModalOpen(true);
  }, [handleManageProjects]);

  // The top bar's tool strip, for the selected project: its tabs in the
  // user's order, the active one marked, the "+" library for the rest.
  // A deploy in flight marks the strip's Deploy tab from every tool. Deploy
  // history is a deployer's view (`manage_project`), so only they ask.
  const runningDeploys = useRunningDeploys(canManageProject ? navbarProjectId : null);
  const runningDeployStatus = runningDeploysStatus(runningDeploys);
  // A primitive key, so the memo below only rebuilds when what the strip says changes.
  const runningDeployTitle = runningDeployStatus?.title ?? null;
  const runningDeployWaiting = runningDeployStatus?.waitingForInput ?? false;
  const navbarTools = useMemo(() => {
    if (!navbarProjectId) return undefined;
    const projectId = navbarProjectId;
    return {
      tabs: tabLayouts[projectId]?.stripTabs ?? DEFAULT_STRIP_TOOLS,
      counts: paneToolCounts.get(projectId),
      running: runningDeployTitle ? { deploy: { title: runningDeployTitle, waitingForInput: runningDeployWaiting } } : undefined,
      hrefFor: targetServerId ? (tab: ToolId) => buildTabPath(targetServerId, projectId, tab) : undefined,
      libraryHref: targetServerId ? buildToolLibraryPath(targetServerId, projectId) : undefined,
      onSelectTab: (tab: ToolId) => handlePaneSelect(projectId, { kind: 'tab', tab }),
      // The "+" opens the tool library — a pane selection like a tool is, so
      // it travels the same path as every other row and tab click.
      onOpenLibrary: () => handlePaneSelect(projectId, LIBRARY_SELECTION),
      onShowTab: (tab: ToolId) => handleShowTab(projectId, tab),
      onHideTab: (tab: ToolId) => handleHideTab(projectId, tab),
      onReorderTabs: (tabs: ToolId[]) => handleReorderStripTabs(projectId, tabs),
    };
  }, [navbarProjectId, tabLayouts, paneToolCounts, runningDeployTitle, runningDeployWaiting, targetServerId, handlePaneSelect, handleShowTab, handleHideTab, handleReorderStripTabs]);

  // Ctrl+Shift+P — back to the previously shown project (was the picker's).
  usePreviousProjectShortcut(shellNav?.onOpenProject);

  // A rail square click: switch server, open in a new tab, or — for the
  // connected server, from Home — return to its workspace. See the hook.
  const handleSelectServer = useRailServerSelect({ connectedServerId: targetServerId, homeNav: shellNav });
  // RunHQ desktop: Ctrl+Tab / Ctrl+Shift+Tab step through the rail, as a browser steps through its tabs —
  // on from the server still loading, when one is, so repeated presses keep moving.
  const pendingServerId = usePendingServerView();
  // RunHQ desktop: a retired "This computer" workspace moves onto this computer's host, once per run.
  useThisComputerMoveAtLaunch();
  useServerCycle((direction) => {
    const from = pendingServerId ?? targetServerId;
    const next = nextRailServerId(sortedWebServers.map((s) => s.id), from, direction);
    if (next && next !== from) handleSelectServer(next);
  });
  // RunHQ desktop: the shell (title bar + this rail, with its servers) is drawn, so this copy of the app can
  // replace the one on screen without the window ever going blank.
  const railReady = sortedWebServers.length > 0;
  useEffect(() => { if (railReady) signalShellReady(); }, [railReady]);

  // The chat dock: the one place chat rooms live now (the pane lists
  // projects only). It is docked over the content area on every page, toggled from
  // the top bar. The rooms' management actions (new / settings / delete) are
  // the dock switcher's, with the same permission gates the pane's rows had.
  // Runs the assistant's client tools (navigate, create task/job, deploy…)
  // for this tab — mounted here, once, so a `/agent` command in a room is
  // served whether or not the dock is showing the assistant.
  useAssistantClientTools();
  // Chat rooms remembered per server: on every server switch, drop the old
  // server's dock state FIRST (its room id means nothing here, and the dock
  // would otherwise "forget" it into the assistant view and shadow the stored
  // record), then load this server's.
  useEffect(() => {
    const dock = useChatDockStore.getState();
    dock.clearAll();
    if (targetServerId) void dock.hydrate(targetServerId);
  }, [targetServerId]);

  /** Delete a chat channel. The ONE delete: the dock's room menu and the
   *  sidebar chat row's context menu both land here, so the confirmation and
   *  the cleanup after it are the same wherever the user started — the API has
   *  no undo. The channel is NAMED in the prompt because the menu (and, from
   *  the sidebar, the row it was opened on) is gone by the time the dialog is
   *  up: "this channel" alone asked the user to confirm a deletion whose
   *  target they could no longer see. */
  const handleDeleteChannel = useCallback((channelId: string) => {
    const name = useChannelStore.getState().channels.get(channelId)?.name?.trim();
    if (!confirm(`Delete ${name ? `“${name}”` : 'this channel'}? All messages will be lost.`)) return;
    void unifiedDeleteChannel(channelId);
    useChatDockStore.getState().forgetChannel(channelId);
  }, [unifiedDeleteChannel]);

  const handleOpenChannelSettings = useCallback((channelId: string) => {
    selectChannel(channelId);
    setCurrentPage('channel-settings');
    closeMobileDrawer();
  }, [selectChannel, setCurrentPage, closeMobileDrawer]);

  /** Reset every field the new-channel modal owns, so the next open is clean. */
  const closeNewChannelModal = useCallback(() => {
    setIsNewChannelModalOpen(false);
    setNewChannelName('');
    setNewChannelDescription('');
    setNewChannelPrivate(true); // see the state's declaration: private is the inherited default
    setNewChannelProjectId(null);
    setCreateInCategoryId(null);
    setCreateChannelError(null);
  }, []);

  /** Open the new-channel flow for a project (the dock's "+ New channel"). */
  const handleAddChannel = useCallback((projectId: string) => {
    setNewChannelName('');
    setNewChannelDescription('');
    setNewChannelPrivate(true); // see the state declaration: private is the inherited default
    setNewChannelType('chat');
    setNewChannelProjectId(projectId);
    setCreateInCategoryId(null);
    setCreateChannelError(null);
    setIsNewChannelModalOpen(true);
    // The modal is what the user needs to see next; the drawer would sit over
    // it. No-op on desktop.
    closeMobileDrawer();
  }, [closeMobileDrawer]);

  /**
   * A drag-reorder of the rail: the order lives in the server store (the rail
   * renders it from there), every other copy of the app on this device is
   * told (desktop server views, other tabs), and it is persisted.
   * Fire-and-forget, exactly as the pre-rail `saveWsOrder` was: a failed save
   * is logged, never surfaced over a drag the user already saw succeed.
   */
  const handleServerReorder = useCallback((newOrder: string[]) => {
    reorderServers(newOrder)
      .catch(err => console.error('[Layout] Failed to save server order:', err));
  }, []);

  // The server list (icons, names, order) is the account's: the other copies
  // of the app (desktop server views, browser tabs) share theirs with this one.
  useEffect(() => shareServerList(), []);


  // Sync current server with connected server's serverId
  // Only sync when actually connected — prevents stale connectionStore.serverId
  // from overwriting currentServerId after creating/selecting a new server
  useEffect(() => {
    if (isConnected && serverId && serverId !== currentServerId) {
      setCurrentServerId(serverId);
    }
  }, [isConnected, serverId, currentServerId, setCurrentServerId]);


  // Every channel on the workspace, by id — handed to the modals below that
  // need to look one up by id.

  // Poll system usage every 5s when connected
  useEffect(() => {
    if (!isConnected) { setSystemUsage(null); return; }
    const fetchUsage = () => window.server?.getSystemUsage?.().then(d => { if (d) setSystemUsage(d); });
    fetchUsage();
    const interval = setInterval(fetchUsage, 5_000);
    return () => clearInterval(interval);
  }, [isConnected]);

  // Fetch server provider + version once when connected. The provider is in
  // the rail's list already; the cloud round trip is only for a server the
  // list does not hold (a deep link that outran it).
  useEffect(() => {
    if (!isConnected || !serverId) { setServerProvider(null); setServerVersion(null); return; }
    const listedProvider = useServerStore.getState().cloudServers.get(serverId)?.provider;
    if (listedProvider) {
      setServerProvider(listedProvider);
    } else {
      window.server?.cloud?.getServerInfo?.(serverId).then((result: any) => {
        if (result?.success && result.server?.provider) {
          setServerProvider(result.server.provider);
        }
      });
    }
    // Fetch server version + feature flags from /info. `applyServerInfo` is
    // deliberate: this effect re-runs on every reconnect, and `getServerInfo()`
    // returns null for any failure — writing `{}` on one racing probe used to
    // switch a live feature off until a later reconnect happened to succeed.
    window.server?.getServerInfo?.().then((info: any) => applyServerInfo(info ?? null));
  }, [isConnected, serverId]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target as Node)) {
        setIsUserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Auto-focus delete button when confirmation modal opens
  useEffect(() => {
    if (deleteConfirmAgentId && deleteButtonRef.current) {
      deleteButtonRef.current.focus();
    }
  }, [deleteConfirmAgentId]);

  // Close settings with ESC key
  useEffect(() => {
    if (currentPage !== 'settings') return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCurrentPage('home');
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [currentPage, setCurrentPage]);

  // Ctrl+` / Ctrl+Shift+` to switch between agents
  // Uses preview mode: cycling just highlights, releasing Ctrl commits the selection
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ctrl+` (backtick) to cycle agents - works in browser unlike Ctrl+Tab
      if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        const agentArray = Array.from(agents.values());
        if (agentArray.length === 0) return;

        // Start from preview if we're cycling, otherwise from selected
        const startId = previewAgentId || selectedChannelId;
        const currentIndex = startId
          ? agentArray.findIndex(a => a.id === startId)
          : -1;

        let nextIndex: number;
        if (e.shiftKey) {
          // Ctrl+Shift+` = next agent (down the list)
          nextIndex = currentIndex >= agentArray.length - 1 ? 0 : currentIndex + 1;
        } else {
          // Ctrl+` = previous agent (up the list)
          nextIndex = currentIndex <= 0 ? agentArray.length - 1 : currentIndex - 1;
        }

        // Set preview (doesn't trigger load, just highlights in sidebar)
        setPreviewAgentId(agentArray[nextIndex].id);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      // When Ctrl is released and we have a preview, commit the selection
      if (e.key === 'Control' && previewAgentId) {
        selectChannel(previewAgentId);
        setPreviewAgentId(null);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keyup', handleKeyUp);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('keyup', handleKeyUp);
    };
  }, [agents, selectedChannelId, previewAgentId, selectChannel]);

  // Alt+Up/Down cycles the current project's jobs, Ctrl+Shift+` toggles the
  // last channel.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const step = resolveJobCycleShortcut(e);
      if (step !== null) {
        // A focused control that owns Alt+Up/Down has already claimed the
        // press — sidebar and dashboard reordering, the review editor's hunk
        // stepping, CodeMirror's move-line — and a <select> opens on it.
        if (e.defaultPrevented || e.target instanceof HTMLSelectElement) return;
        e.preventDefault();

        const serverId = useConnectionStore.getState().serverId;
        const directory = serverId
          ? useUserDirectoryStore.getState().byServer.get(serverId)
          : undefined;
        const currentUserId = useAuthStore.getState().user?.id ?? null;
        const resolveName = (id: string) => directory?.get(id)?.name ?? null;

        // Both form factors route content the same way now — selected project +
        // pane selection + selected job, NOT selectedChannelId/currentPage — so
        // there is one cycling model: the CURRENT project's jobs, exactly the
        // Jobs-tab sidebar list, selected through the pane's own model. The
        // mobile branch that used to live here cycled channels and jobs across
        // every project in the deleted drawer's visual order and cleared
        // selectedProjectId, which nothing routes on; it stranded the page on a
        // loader.
        const projectId = useProjectStore.getState().selectedProjectId;
        if (!projectId) return;
        const currentJobId = useJobStore.getState().selectedJobId;
        const order = buildProjectJobNavOrder({
          projectId,
          jobs: useJobStore.getState().jobs,
          selectedJobId: currentJobId,
          currentUserId,
          resolveName,
        });
        if (order.length === 0) return;

        const currentIndex = currentJobId ? order.indexOf(currentJobId) : -1;
        const nextIndex = step < 0
          ? (currentIndex <= 0 ? order.length - 1 : currentIndex - 1)
          : (currentIndex >= order.length - 1 ? 0 : currentIndex + 1);
        const nextId = order[nextIndex];

        useJobStore.getState().selectJob(nextId);
        useTabStore.getState().selectTab(projectId, 'jobs');
        // The cursor follows into the new job's prompt, so the next keys
        // typed go to it (taken by its composer or terminal once it is up).
        useJobPromptFocusStore.getState().request(nextId);
        // Mark the job's backing channel as read
        const navJob = useJobStore.getState().getJob(nextId);
        if (navJob?.channelId) {
          const unread = useUnreadStore.getState();
          unread.markAsRead(navJob.channelId, unread.serverCounts.get(navJob.channelId) ?? 0);
        }
        return;
      }

      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.key === '~' || e.key === '`') {
        e.preventDefault();
        if (previousChannelId && previousChannelId !== selectedChannelId) {
          selectChannel(previousChannelId);
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectedChannelId, previousChannelId, selectChannel]);

  // Cmd+Delete (Mac) / Ctrl+Delete archives the selected job and marks its
  // task as done. Typing keeps the chord: in a text field or terminal it
  // deletes a word, so it is left to the field there.
  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      if (!isArchiveJobShortcut(e, isMacPlatform())) return;
      if (isTextEditingKeyEvent(e) || isTerminalKeyEvent(e)) return;
      e.preventDefault();

      const jobId = useJobStore.getState().selectedJobId;
      if (!jobId) return;

      const job = useJobStore.getState().getJob(jobId);
      if (!job) return;

      // Mark linked todo as done
      if (job.todoId) {
        // The row may be older than the hydration window: fetch before deciding.
        await useTodoStore.getState().ensureTodoBody(job.todoId);
        const todo = useTodoStore.getState().todos.get(job.todoId);
        // Monotonic: only advance to `done`; never revive a cancelled task and
        // never pull a reviewed/merged/deployed task backwards.
        if (todo) {
          const rank = todoStatusRank(todo.status);
          if (rank >= 0 && rank < todoStatusRank('done')) {
            await useTodoStore.getState().updateTodo(job.todoId, { status: 'done' });
          }
        }
      }

      // Finish the job (session ended, archived — its task can continue it)
      // and go back to where the person was before opening it.
      if (await useJobStore.getState().endJob(jobId)) {
        useJobStore.getState().selectJob(null);
        // Navigate back to previous channel/project
        const prev = useJobStore.getState().consumePreJobSelection();
        if (prev) {
          if (prev.channelId && useChannelStore.getState().channels.has(prev.channelId)) {
            selectChannel(prev.channelId);
          } else if (prev.projectId) {
            useProjectStore.getState().selectProject(prev.projectId);
          }
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [selectChannel]);

  // Ctrl+Shift+K to create a new task with selected text as description
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.key !== 'K' && e.key !== 'k') return;
      e.preventDefault();

      // Capture selected text before any navigation clears it
      const selectedText = window.getSelection()?.toString()?.trim() || '';

      const channels = useChannelStore.getState().channels;
      const projectId = resolveProjectIdForShortcut({
        selectedProjectId: useProjectStore.getState().selectedProjectId,
        selectedChannelId: useChannelStore.getState().selectedChannelId,
        selectedJobId: useJobStore.getState().selectedJobId,
        channels,
        getJob: useJobStore.getState().getJob,
      });
      // No project context (e.g. on Reports/agent pages, or a server-level
      // channel with no project) → no-op. The previous "pick any todo channel"
      // fallback dumped tasks into whichever todo channel hydrated first
      // (Marketing in the affected workspace), regardless of where the user was.
      if (!projectId) return;

      const todoChannelId = findTodoChannelForProject(channels, projectId);
      if (!todoChannelId) return;

      // Open the page-level CreateTodoModal (mounted in ServerPage) over the
      // current tab. We deliberately do NOT navigate to the Todo tab — the
      // modal is a portal overlay, so the user stays exactly where they are.
      useTodoStore.getState().requestCreateTask(todoChannelId, selectedText);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Ctrl+Shift+J to open the QuickTask modal for the current project context.
  // Mirrors the resolution rules used by Ctrl+Shift+K — explicit project,
  // then the project of the active channel or job. No-ops outside a project.
  useEffect(() => {
    if (!isAdmin) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.key !== 'J' && e.key !== 'j') return;

      const projectId = resolveProjectIdForShortcut({
        selectedProjectId: useProjectStore.getState().selectedProjectId,
        selectedChannelId: useChannelStore.getState().selectedChannelId,
        selectedJobId: useJobStore.getState().selectedJobId,
        channels: useChannelStore.getState().channels,
        getJob: useJobStore.getState().getJob,
      });
      if (!projectId) return;

      e.preventDefault();
      useJobStore.getState().setQuickTaskProjectId(projectId);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isAdmin]);

  // Ctrl+Shift+R to run the selected job's workflow, and Ctrl+Shift+M to merge
  // its pull request — the keyboard equivalents of the chat-header Run button and
  // the job-header Merge button. Both route through the shared control stores the
  // mounted views publish to (workflowRunControlStore / jobMergeControlStore), so
  // a shortcut press runs the exact same code path as clicking the button — no
  // merge/run logic is duplicated here. `resolveJobActionShortcut` owns the
  // decision (modifier match + runnable/mergeable gate check); we only
  // preventDefault — overriding the browser's own Ctrl+Shift+R reload — when it
  // returns an actionable job, leaving the native shortcut untouched otherwise.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Cheap early-out so plain typing never touches the stores.
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;

      const jobId = useJobStore.getState().selectedJobId;
      const action = resolveJobActionShortcut({
        event: e,
        selectedJobId: jobId,
        runGate: jobId ? useWorkflowRunControlStore.getState().gates.get(jobId) : undefined,
        mergeGate: jobId ? useJobMergeControlStore.getState().gates.get(jobId) : undefined,
      });
      if (!action) return;

      e.preventDefault();
      if (action.type === 'run') {
        useWorkflowRunControlStore.getState().requestRun(action.jobId);
      } else {
        useJobMergeControlStore.getState().requestMerge(action.jobId);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Ctrl+Shift+L — talk to the chat agent: show the chat sidebar and put the
  // cursor in its composer. See `useChatAgentShortcut`.
  useChatAgentShortcut(chatDockHostRef);

  const handleRestartServer = useCallback(async (wsId: string) => {
    setRestartConfirmServerId(null);
    if (restartingServerId) return;
    setRestartingServerId(wsId);
    setRestartError(null);
    try {
      const result = await window.server?.cloud?.restartMachine?.(wsId);
      if (!result?.success) {
        if (result?.code === 'host_capacity') {
          setMigrateHostServerId(wsId);
        } else {
          setRestartError(result?.error ?? 'Failed to restart server');
        }
        setRestartingServerId(null);
        return;
      }
      // On success: keep restartingServerId set so the overlay shows.
      // It will be cleared when the WS disconnects (reconnecting overlay takes over).
    } catch (err) {
      setRestartError(err instanceof Error ? err.message : 'Failed to restart server');
      setRestartingServerId(null);
    }
  }, [restartingServerId]);

  // Clear restarting overlay once the WebSocket disconnects (reconnecting overlay takes over)
  useEffect(() => {
    if (restartingServerId && !isConnected) {
      setRestartingServerId(null);
    }
  }, [restartingServerId, isConnected]);

  const [leaveConfirmServerId, setLeaveConfirmServerId] = useState<string | null>(null);
  // Shown when the workspace owner tries to leave — they can't, so we explain
  // why and route them to Server Settings (where the workspace can be deleted).
  const [showOwnerCannotLeave, setShowOwnerCannotLeave] = useState(false);

  const handleLeaveServer = useCallback(async (serverIdToLeave: string) => {
    if (!authUser?.id || !authToken) return;
    try {
      if (serverIdToLeave === serverId && window.server?.roles?.leaveServer) {
        // Connected-server path: strips local workspace roles, then proxies the
        // membership removal to the cloud API.
        const result = await window.server.roles.leaveServer();
        if (!result?.success) {
          throw new Error(result?.error || 'Failed to leave server');
        }
      } else {
        await leaveCloudServer(serverIdToLeave, authUser.id, authToken);
      }

      if (serverIdToLeave === serverId) {
        await disconnect?.();
      }

      await fetchCloudServers();
      const remaining = Array.from(useServerStore.getState().cloudServers.values())
        .filter(p => p.id !== serverIdToLeave && isUserFacingServer(p));
      const nextServerId = remaining[0]?.id ?? null;
      setCurrentServerId(nextServerId);
      if (nextServerId) {
        navigate(`/server/${nextServerId}`);
      } else {
        navigate('/');
      }
    } catch (err) {
      console.error('Failed to leave server:', err);
    }
    setLeaveConfirmServerId(null);
  }, [authUser?.id, authToken, serverId, disconnect, fetchCloudServers, setCurrentServerId, navigate]);

  const handleAgentClick = useCallback((agentId: string) => {
    // Delay the completed → idle transition so user can read the summary
    const agent = agents.get(agentId);
    if (agent?.status === 'completed') {
      setTimeout(() => window.server.agents.viewed(agentId), 30000);
    }
    selectChannel(agentId);
    setCurrentPage('home');
    closeMobileDrawer();
  }, [agents, selectChannel, setCurrentPage, closeMobileDrawer]);

  const handleNewAgent = () => {
    setIsNewAgentModalOpen(true);
    setNewAgentDescription('');
    setTimeout(() => newAgentInputRef.current?.focus(), 100);
  };

  const handleCreateAgent = async () => {
    if (!newAgentDescription.trim() || isCreatingAgent) return;
    if (!serverId) {
      setCreateAgentError('No server selected');
      return;
    }

    setIsCreatingAgent(true);
    setCreateAgentError(null);
    try {
      const description = newAgentDescription.trim();
      const agentName = description.slice(0, 50) + (description.length > 50 ? '...' : '');

      const agentId = await createAgent({
        serverId: serverId,
        name: agentName,
        objective: description,
        runtime: newAgentRuntime,
        categoryId: (createInCategoryId && createInCategoryId !== '__uncategorized__') ? createInCategoryId : undefined,
      });

      if (agentId) {
        setIsNewAgentModalOpen(false);
        setNewAgentDescription('');
        setCreateAgentError(null);
        setCreateInCategoryId(null);
        selectChannel(agentId);
        setCurrentPage('home');
      } else {
        setCreateAgentError('Failed to create agent - no response from server');
      }
    } catch (error) {
      console.error('Failed to create agent:', error);
      setCreateAgentError(error instanceof Error ? error.message : 'Failed to create agent');
    } finally {
      setIsCreatingAgent(false);
    }
  };

  const handleDeleteAgent = async (agentId: string) => {
    const agent = agents.get(agentId);
    if (agent && (agent.status === 'working' || agent.status === 'needs_help')) {
      try {
        await stopAgent(agentId);
      } catch {
        // Ignore stop errors during delete
      }
    }
    await deleteAgent(agentId);
    setDeleteConfirmAgentId(null);
  };

  const handleServerSelect = async (newServerId: string) => {
    console.log('[Layout] handleServerSelect called with:', newServerId, 'current:', currentServerId);


    if (newServerId === currentServerId) {
      return;
    }

    // Get the server entry to check its status
    const server = cloudServers.get(newServerId);
    console.log('[Layout] Server lookup result:', server?.name, 'serverStatus:', server?.serverStatus, 'serverUrl:', server?.serverUrl);
    if (!server) {
      console.log('[Layout] Server not found!');
      return;
    }

    // Set switching state to keep UI visible during transition
    setSwitching(true);

    // Check if this is a local server
    const localConfigs = await window.server?.localServer?.getAllLocalConfigs() || [];
    const isLocalServer = localConfigs.some(c => c.serverId === newServerId);

    // Check if we're on web (no window.server) vs desktop Electron
    const isWebClient = !window.server?.localServer;

    if (isWebClient) {
      // Web client: Just navigate and let ServerPage handle the connection
      // ServerPage properly fetches session token from cloud API
      console.log('[Layout] Web client - navigating to server, letting ServerPage handle connection');
      clearWorkspaceScopedStores();
      selectServer(newServerId);  // Update current server in store so dropdown shows correct selection
      setSwitching(false);
      navigate(`/server/${newServerId}`);
      return;
    }

    // Desktop Electron client below
    if (isLocalServer) {
      // Handle local server - servers stay running, just reconnect
      try {
        // Clear workspace-scoped stores immediately to prevent showing stale data
        clearWorkspaceScopedStores();

        // Update current server in store
        selectServer(newServerId);

        // Get cloud auth token for API calls (like compression)
        setSwitchingStatus('Authenticating...');
        const authState = await window.server?.cloud?.getAuthState?.();
        const cloudToken = authState?.token || undefined;

        // Start server (returns instantly if already running)
        setSwitchingStatus('Starting server...');
        console.log('[Layout] Switching to server:', newServerId);
        const result = await window.server?.localServer?.start({ serverId: newServerId });
        if (!result?.success) {
          console.error('[Layout] Failed to start local server:', result?.error);
          setSwitching(false);
          return;
        }

        // Disconnect from old server and connect to new one
        setSwitchingStatus('Connecting...');
        await disconnect();
        await connect(result.url!, cloudToken);

        // Save session
        setSwitchingStatus('Loading data...');
        await window.server?.session?.save({
          lastServerId: newServerId,
          lastServerName: server.name,
          lastServerUrl: result.url,
          isLocalServer: true,
        });
      } catch (err) {
        console.error('[Layout] Error switching local server:', err);
        setSwitching(false);
        return;
      }
    } else if (server.serverStatus === 'online' && server.serverUrl) {
      // Cloud server is online - connect to it
      console.log('[Layout] Online server path - connecting to:', server.serverUrl);
      try {
        // Clear workspace-scoped stores immediately to prevent stale data
        clearWorkspaceScopedStores();

        setSwitchingStatus('Authenticating...');
        const authState = await window.server?.cloud?.getAuthState?.();
        const token = authState?.token;

        setSwitchingStatus('Connecting...');
        await disconnect();
        // Pass machineId for per-machine routing
        await connect(server.serverUrl, token || undefined, server.machineId, undefined, newServerId);

        // Save session on success
        setSwitchingStatus('Loading data...');
        await window.server?.session?.save({
          lastServerId: newServerId,
          lastServerName: server.name,
          lastServerUrl: server.serverUrl,
          lastMachineId: server.machineId,
          isLocalServer: false,
        });
      } catch (err) {
        console.error('[Layout] Error connecting to cloud server:', err);
        // Error will be shown in modal via connectionError state
        return; // Don't clear switching - let user see the error
      }
    } else {
      // Offline cloud server - just switch the selected server locally
      console.log('[Layout] Offline server path - just switching server');
      clearWorkspaceScopedStores();
      selectServer(newServerId);
    }

    console.log('[Layout] About to navigate to:', `/server/${newServerId}`);
    selectChannel(null);
    setSwitching(false);

    // Navigate to the new server URL
    navigate(`/server/${newServerId}`);
  };

  const handleRenameServer = async (serverIdToRename: string) => {
    if (!editingServerName.trim()) return;
    await renameCloudServer(serverIdToRename, editingServerName.trim());
    setEditingServerId(null);
    setEditingServerName('');
  };

  // Redirect non-admins away from admin-only settings pages
  useEffect(() => {
    if (!isAdmin && (currentPage === 'channel-settings' || currentPage === 'agent-entity-settings' || currentPage === 'project-settings')) {
      setCurrentPage('home');
    }
  }, [isAdmin, currentPage, setCurrentPage]);

  // Server settings is URL-driven (/server/:id/settings) — same admin gate,
  // but enforced on the pathname. useIsAdmin stays true until permissions
  // hydrate, so a deep-linking admin is never bounced prematurely.
  useEffect(() => {
    if (!isAdmin && targetServerId && isServerSettingsPath(targetServerId, locationPathname)) {
      navigate(buildServerHomePath(targetServerId), { replace: true });
    }
  }, [isAdmin, targetServerId, locationPathname, navigate]);

  // Full-screen pages (no sidebar). Server / project / channel / agent settings
  // render inside the normal layout as an overlay so the underlying view stays
  // mounted and is revealed when settings closes.
  if (currentPage === 'settings') {
    return (
      <div className="h-full bg-slate-900 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0">{children}</div>
        {/* Invite Member Modal (needed here since settings pages return early) */}
        <InviteMemberModal
          isOpen={showInviteModal}
          onClose={() => setShowInviteModal(false)}
          serverId={currentServerId || ''}
          serverName={(currentServerId ? cloudServers.get(currentServerId)?.name : '') || connectionServerName || ''}
        />
      </div>
    );
  }

  // The signed-in user's menu — settings, My Servers, Marketing, the admin
  // console, sign out. It rides in the top bar's right slot (`navbar` variant:
  // the dropdown opens downward), which is the one place on screen that is the
  // same on a desktop, in the mobile drawer and on the Home hub.
  //
  // Embedded, the menu keeps only what belongs to the account and hands it to
  // the app, which owns those places: Settings is the app's native settings
  // screen (`navigate /settings`), and Sign out ends the APP's session (the
  // auth store's session authority sends `auth.signOut`; nothing is revoked
  // here). My Servers and Marketing are server-level hub pages and the admin
  // console a browser tab — none of them a place inside the project this
  // embed shows — so they are left to the app's own navigation.
  const profileMenuProps = host ? {
    user: cloudUser,
    onOpenSettings: () => host.navigate('/settings'),
    onSignOut: async () => { await disconnect(); await window.server?.cloud?.logout(); },
  } : {
    user: cloudUser,
    onOpenSettings: () => setCurrentPage('settings'),
    // "My Servers" — the full server roster page. Lives here (the account
    // menu) since the home hub's left sidebar that used to host it is gone.
    onOpenServers: targetServerId
      ? () => { closeMobileDrawer(); navigate(buildServerHomePath(targetServerId, 'dashboard')); }
      : undefined,
    // "Marketing" — the cross-server portfolio. Lives in the account menu
    // beside "My Servers" because, like it, it spans every server rather than
    // belonging to the one currently open.
    onOpenMarketing: targetServerId && isHomeSectionOffered('marketing')
      ? () => { closeMobileDrawer(); navigate(buildServerHomePath(targetServerId, 'marketing')); }
      : undefined,
    onSignOut: async () => { await disconnect(); await window.server?.cloud?.logout(); },
    onOpenAdminConsole: authToken && openAdminConsoleTab ? openAdminConsoleTab : undefined,
  };

  return (
    <ShellChromeProvider value={shellChrome.claim}>
    <div className="h-full bg-slate-900 flex flex-col overflow-hidden">
      <MfaEnforcementBanner />
      {/* Switching Server Modal */}
      {switching && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className="bg-slate-800 rounded-xl p-8 shadow-2xl border border-slate-700 flex flex-col items-center gap-3 min-w-[280px]">
            {connectionError ? (
              <>
                <AlertCircle className="w-8 h-8 text-red-300" />
                <div className="text-[15px] font-semibold text-slate-100">Couldn&apos;t connect</div>
                <div className="text-slate-400 text-sm text-center max-w-[240px]">
                  {connectionError}
                </div>
                <button
                  onClick={() => {
                    setSwitching(false);
                    setConnectionError(null);
                    disconnect(); // Clean up any partial connection
                  }}
                  className={`mt-2 ${SECONDARY_BUTTON}`}
                >
                  Close
                </button>
              </>
            ) : (
              <>
                <Loader className="w-8 h-8 text-blue-300 animate-spin" />
                <div className="text-[15px] font-semibold text-slate-100">Switching server</div>
                <div className="text-slate-400 text-sm">
                  {switchingStatus || 'One moment…'}
                </div>
                <button
                  onClick={() => {
                    setSwitching(false);
                    disconnect();
                  }}
                  className={`mt-2 ${SECONDARY_BUTTON}`}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Mobile Drawer — not embedded: the app's own drawer replaces it. */}
      {isMobile && !embedded && (
        <>
          {mobileDrawerOpen && (
            <div
              className="mobile-drawer-backdrop"
              onClick={() => setMobileDrawerOpen(false)}
            />
          )}
          <div className={`mobile-drawer ${mobileDrawerOpen ? 'open' : 'closed'}`}>

            {/* Sidebar - Mobile: the SAME channel pane the desktop shell
                renders, under a server switcher. Mobile has no server rail, so
                the switcher stays as the drawer's header; everything below it
                is ChannelPane, which also supplies the account footer. */}
            <aside className="flex flex-col h-full min-h-0">
              {/* Server Header: Home, then the server switcher (MobileDrawerHeader). */}
              <MobileDrawerHeader
                homeHref={homeHref}
                isHomeActive={isHomeActive}
                onGoHome={() => { closeMobileDrawer(); if (homeHref) navigate(homeHref); }}
                switcher={{
                  servers: sortedWebServers,
                  activeServerId: targetServerId,
                  activeServerName: connectionServerName || sortedWebServers.find(w => w.id === targetServerId)?.name || '',
                  unseenCounts: serverUnseenCounts,
                  recentIds: getRecentServerIds(),
                  isAdmin,
                  canLeave: !!serverId,
                  onSelectServer: (id) => { pushRecentServer(id); localStorage.setItem('last_server_id', id); closeMobileDrawer(); navigate(`/server/${id}`); },
                  onShowAll: () => { closeMobileDrawer(); if (targetServerId) navigate(buildServerHomePath(targetServerId, 'dashboard')); },
                  onInvite: () => { closeMobileDrawer(); setShowInviteModal(true); },
                  onCreateProject: () => { closeMobileDrawer(); setNewProjectInitialMode(DEFAULT_NEW_PROJECT_MODE); setIsNewProjectModalOpen(true); },
                  onServerSettings: () => { closeMobileDrawer(); setServerSettingsTab(null); if (targetServerId) navigate(buildServerSettingsPath(targetServerId)); },
                  onLeave: () => {
                    closeMobileDrawer();
                    if (!serverId) return;
                    if (isServerOwner) { setShowOwnerCannotLeave(true); return; }
                    setLeaveConfirmServerId(serverId);
                  },
                }}
              />

              {/* Navigation — the same ChannelPane the desktop shell mounts.
                  The drawer used to host a second, older channel list that only
                  mobile reached; it never learned about chat channels, and after
                  the shell unification its selections had no renderer at all.
                  The account menu is not here (nor in ChannelPane): it is in
                  the top bar, which mobile has too. */}
              {homeSection ? (
                <HomeNavPane
                  className="flex-1 min-h-0"
                  serverId={targetServerId ?? null}
                  section={homeSection}
                  onSelect={(section) => { closeMobileDrawer(); goHomeSection(section); }}
                />
              ) : (
                <ChannelPane
                  className="flex-1 min-h-0"
                  serverId={targetServerId ?? null}
                  projects={paneProjects}
                  activeProjectId={navbarProjectId}
                  dashboard={paneDashboard}
                  toolCounts={paneToolCounts}
                  onOpenProject={handleOpenProject}
                  onOpenProjectSettings={handleOpenProjectSettings}
                  onReorderProjects={handleReorderProjects}
                  header={paneHeader}
                  showServerHeader={false}
                />
              )}
            </aside>
          </div>
        </>
      )}

      {/* The desktop shell, restored: server rail | channel pane | workspace.
          Mobile hosts the SAME pane inside the slide-in drawer (rendered
          above), so the rail — which mobile replaces with the drawer's server
          switcher — is the only part of the shell that is desktop-only. */}
      <div className="flex flex-1 min-h-0">
      {!isMobile && !embedded && (
        <ServerRail
          servers={sortedWebServers}
          activeServerId={targetServerId}
          pendingServerId={pendingServerId}
          unseenCounts={serverUnseenCounts}
          activity={serverActivity}
          isAdmin={isAdmin}
          isOwner={isOwner}
          restartingServerId={restartingServerId}
          homeHref={homeHref}
          isHomeActive={isHomeActive}
          onGoHome={() => { if (homeHref) navigate(homeHref); }}
          onSelectServer={handleSelectServer}
          onCreateServer={() => setShowCreateServerModal(true)}
          onInvite={() => setShowInviteModal(true)}
          onRestart={(id) => setRestartConfirmServerId(id)}
          onLeave={(id) => {
            if (id === serverId && isServerOwner) { setShowOwnerCannotLeave(true); return; }
            setLeaveConfirmServerId(id);
          }}
          onReorder={handleServerReorder}
        />
      )}
      {/* The middle column: the hub's own nav on a hub URL, the project's
          channel pane everywhere else. Same width, same footer — only what it
          lists changes. */}
      {!isMobile && !embedded && !sidebarCollapsed && !serverSettingsFullBleed && homeSection && (
        <HomeNavPane
          serverId={targetServerId ?? null}
          section={homeSection}
          onSelect={goHomeSection}
          onCollapse={collapseSidebar}
        />
      )}
      {!isMobile && !embedded && !sidebarCollapsed && !serverSettingsFullBleed && !homeSection && (
        <ChannelPane
          serverId={targetServerId ?? null}
          projects={paneProjects}
          activeProjectId={navbarProjectId}
          dashboard={paneDashboard}
          toolCounts={paneToolCounts}
          onOpenProject={handleOpenProject}
          onOpenProjectSettings={handleOpenProjectSettings}
          onReorderProjects={handleReorderProjects}
          header={paneHeader}
          onCollapse={collapseSidebar}
        />
      )}
      {/* The workspace column: the top bar and everything under it. `relative`
          is what the chat panel positions against — it drops from the TOP of
          this column by one identity row, so it covers the bar's TOOLS row
          and stops under the account badge (see `ChatDock`). The column, not
          the content row below, because the tools row is part of what the
          panel covers; and not the window, because the bar is not always the
          same distance from the top of the screen (the MFA banner sits above
          it). */}
      <div
        className="flex flex-col flex-1 min-w-0 min-h-0 relative"
        // With the bar away there is no identity row for the chat panel to
        // hang under, so it drops from the column's top edge.
        style={navbarHidden ? ({ '--runhq-navbar-identity-h': '0px' } as React.CSSProperties) : undefined}
      >
      {/* The active channel's header, in BOTH form factors. The project's
          name up here is a switcher (`projectSwitcher`) whenever a project is
          on screen — the pane lists every project too, but the name is the
          thing in plain sight, and a name that does nothing when pressed was
          the report. The server half (`serverHeader`) still
          moves up here only once the pane is folded away, since the pane's
          own header carries it the rest of the time. The account badge is
          the bar's, always:
          the pane collapses, drawers and is swapped for the hub's nav, so its
          old footer was three places to find one account. On mobile the bar
          also carries the drawer toggle: the pane is the drawer there, and
          while every view hand-rolled its own hamburger only five had one, so
          the other ten were dead ends. */}
      {!navbarHidden && <ProjectNavbar
        projectId={navbarProjectId}
        selection={navbarSelection}
        heading={navbarHeading}
        tools={navbarTools}
        isMobile={isMobile}
        /* Embedded, the bar's leading control opens the APP's drawer
           (`drawer.open`) — the app has no header of its own on these screens,
           and its drawer is the server/project navigation the web's drawer,
           rail and pane would otherwise duplicate. */
        onOpenHostNavigation={host ? host.openDrawer : undefined}
        onExpandSidebar={!isMobile && !embedded && sidebarCollapsed ? expandSidebar : undefined}
        /* The folded pane's server header: its name and the server-level
           menu, which go off screen with the column otherwise. */
        serverHeader={!isMobile && !embedded && sidebarCollapsed ? { serverId: targetServerId ?? null, ...paneHeader } : undefined}
        /* The project's name as a dropdown onto every project, with the way
           to the manage-projects page and to a new one — and nothing that
           acts on the CURRENT project, which this bar and its tool strip
           already show. Only where a project is what is on screen — a hub
           section or the Server Dashboard names itself here and the pane
           marks no project active for either. The gear and "New project" go
           to admins, as the server menu's own "New project" and "Server
           settings" rows do. */
        /* Embedded, the project is named plainly: moving between projects is
           the app's drawer's job. */
        projectSwitcher={!navbarHeading && navbarProjectId && !embedded ? (
          <ProjectSwitcherMenu
            projects={paneProjects}
            activeProjectId={navbarProjectId}
            onSelectProject={(projectId) => shellNav?.onOpenProject(projectId)}
            onManageProjects={isAdmin ? handleManageProjects : undefined}
            onCreateProject={isAdmin ? handleCreateProjectFromSwitcher : undefined}
          />
        ) : undefined}
        /* The account badge: one control for the signed-in user, at the top
           right of EVERY page and every form factor. It used to be pinned to
           the bottom of the channel pane, which put it at the far end of a
           column that collapses, hides in a drawer on a phone, and is a
           different component on the Home hub — three places to find one
           account. The chat launcher sits immediately left of it: chat belongs
           to the shell exactly as the account does, and a named button in this
           row beats the round glyph that used to float over the workspace's
           corner on top of whatever the page drew there. It is OUTSIDE the
           dock's host element below, which answers "is the cursor in the
           chat?" for Ctrl+Shift+L — a focused launcher inside it would turn
           the next press into a close instead of an engage. */
        rightSlot={
          <>
            {/* The inbox and Help sit beside the account badge on every
                platform — the desktop title bar included — so the window
                chrome stays the window's. */}
            {/* Approval gates waiting on the server on screen: they expire into a denial, so they sit in view. */}
            {bellServer && <AgentApprovalsInbox key={bellServer.id} />}
            <NotificationBell placement="below" compact server={bellServer} />
            <ChatDockButton />
            <ProfileFooter variant="navbar" {...profileMenuProps} />
          </>
        }
      />}


      {/* Main content — the workspace under the bar, right of the channel
          pane. The chat panel is NOT positioned against this row: it covers
          the bar's tools row too, so it hangs off the column above. */}
      <div className="flex-1 flex min-h-0 min-w-0">
      <main className="flex-1 flex flex-col min-h-0 min-w-0">
        <div className="flex-1 min-h-0 min-w-0 flex flex-col relative">
          {children}
          {/* Restarting overlay — shown after restart API confirms, until WS disconnects */}
          {restartingServerId && restartingServerId === targetServerId && (
            <div className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-slate-900/90">
              <Loader2 className="w-8 h-8 animate-spin text-blue-300 mb-4" />
              <p className="text-slate-300 font-medium">Restarting server…</p>
            </div>
          )}
        </div>
      </main>
      </div>
      {/* The chat panel, hung off the workspace COLUMN — over the tools row,
          under the identity row, down to the bottom of the window.

          `contents`: the wrapper is only somewhere to hang a ref (Ctrl+Shift+L
          asks it whether the cursor is in the chat) — the panel stays a direct
          child of the element it positions against. The chat launcher lives in
          the bar's right slot, OUTSIDE this wrapper, so pressing it while it
          has focus engages the chat instead of closing it. */}
      <div ref={chatDockHostRef} className="contents">
        <ChatDock
          /* The same rule as the top bar: a heading (dashboard, hub, settings)
             means no project is on screen, whatever the store remembers —
             and server settings, which are the whole server's, show none. */
          projectOnScreen={navbarHeading || serverSettingsFullBleed ? null : navbarProjectId}
          canManageChannels={canManageChannels}
          onDeleteChannel={handleDeleteChannel}
          onOpenChannelSettings={handleOpenChannelSettings}
        />
      </div>
      </div>
      </div>

      {/* New Agent Modal (description-based, for channel creation) */}
      <NewAgentModal
        isOpen={isNewAgentModalOpen}
        newAgentDescription={newAgentDescription}
        setNewAgentDescription={setNewAgentDescription}
        createAgentError={createAgentError}
        setCreateAgentError={setCreateAgentError}
        isCreatingAgent={isCreatingAgent}
        onCreateAgent={handleCreateAgent}
        onClose={() => { setIsNewAgentModalOpen(false); setNewAgentDescription(''); setCreateAgentError(null); setCreateInCategoryId(null); }}
        inputRef={newAgentInputRef}
      />

      {/* New Project Modal — every way to start a project: the prompt-first
          composer new users meet on the welcome screen (which launches on its
          own), a blank project, or a GitHub clone (which submit here). */}
      <NewProjectModal
        isOpen={isNewProjectModalOpen}
        initialMode={newProjectInitialMode}
        isCreating={isCreatingProject}
        onClose={() => { setIsNewProjectModalOpen(false); setIsCreatingProject(false); }}
        onSubmit={async (data) => {
          setIsCreatingProject(true);
          try {
            // Throws on failure (after rolling back a project whose repo
            // creation or clone failed) — the modal catches, shows the error
            // and stays open.
            const id = await createProjectMaybeLinkRepo({
              createProject: (d) => useProjectStore.getState().createProject(d),
              createRepo: (draft) => createLinkableGithubRepo({ createMyRepo, fetchMyRepos }, draft),
              linkRepo: (projectId, repo) => linkProjectRepo(projectId, { mode: 'clone', ...repo }),
              deleteProject: (projectId, confirmName) =>
                useProjectStore.getState().deleteProject(projectId, confirmName),
            }, data);
            useProjectStore.getState().selectProject(id);
            useAgentEntityStore.getState().selectAgentEntity(null);
            selectChannel(null);
            setCurrentPage('home');
            setIsNewProjectModalOpen(false);
          } finally {
            setIsCreatingProject(false);
          }
        }}
      />

      {/* New Agent Entity Modal (name-only, for sidebar) */}
      <NewAgentEntityModal
        isOpen={isNewAgentEntityModalOpen}
        isCreating={isCreatingAgentEntity}
        onClose={() => { setIsNewAgentEntityModalOpen(false); setIsCreatingAgentEntity(false); }}
        onSubmit={async (data) => {
          setIsCreatingAgentEntity(true);
          try {
            // A refusal throws to the dialog, which stays open and says why.
            const id = await useAgentEntityStore.getState().createEntity(data);
            if (id) {
              // Route to the new agent's page. The desktop tab shell hosts the
              // agent editor inside a project's Agents tab, so a naive
              // selectProject(null)+page='home' stranded it on the connect-seed
              // loader. routeToAgent handles both shells.
              routeToAgent({ agentId: id, isMobile, serverId, navigate });
            }
            setIsNewAgentEntityModalOpen(false);
          } finally {
            setIsCreatingAgentEntity(false);
          }
        }}
      />

      {/* Process Manager Modal */}
      <ProcessManagerModal
        isOpen={isProcessManagerOpen}
        onClose={() => setProcessManagerOpen(false)}
      />

      {/* Delete Confirmation Modal */}
      <DeleteAgentConfirmModal
        agentId={deleteConfirmAgentId}
        onConfirm={handleDeleteAgent}
        onCancel={() => setDeleteConfirmAgentId(null)}
        deleteButtonRef={deleteButtonRef}
      />

      {/* Restart Server Confirmation Modal */}
      <RestartServerConfirmModal
        serverId={restartConfirmServerId}
        serverName={sortedWebServers.find(w => w.id === restartConfirmServerId)?.name || 'this server'}
        onConfirm={handleRestartServer}
        onCancel={() => setRestartConfirmServerId(null)}
      />

      {/* Host migration — opened when a restart fails with `host_capacity` */}
      {migrateHostServerId && (
        <MigrateHostModal
          serverId={migrateHostServerId}
          onClose={() => setMigrateHostServerId(null)}
          onMigrationStarted={() => {
            // Closing the dialog used to be the whole of it: the migration ran
            // for the next nine minutes with nothing on screen to say so, from
            // wherever in the app the user happened to have hit Restart. Send
            // them to that server, which now renders the migration's progress.
            const startedFor = migrateHostServerId;
            setMigrateHostServerId(null);
            if (startedFor) navigate(buildServerHomePath(startedFor));
          }}
        />
      )}

      {/* Restart failure notice (non-capacity errors) */}
      {restartError && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" role="dialog" aria-modal="true">
          <div className="bg-slate-800 border border-slate-700 rounded-xl p-6 max-w-sm w-full mx-4 shadow-2xl">
            <h2 className="text-[15px] font-semibold text-slate-100 mb-2">Couldn&apos;t restart server</h2>
            <p className="text-sm text-slate-300">{restartError}</p>
            <div className="flex justify-end mt-6">
              <button
                onClick={() => setRestartError(null)}
                className={SECONDARY_BUTTON}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Leave Server Confirmation Modal */}
      <LeaveServerConfirmModal
        serverId={leaveConfirmServerId}
        serverName={sortedWebServers.find(w => w.id === leaveConfirmServerId)?.name || 'this server'}
        onConfirm={handleLeaveServer}
        onCancel={() => setLeaveConfirmServerId(null)}
      />

      {/* Owner-can't-leave explanation (shown instead of the leave confirm when
          the workspace owner clicks "Leave server") */}
      <OwnerCannotLeaveModal
        open={showOwnerCannotLeave}
        onClose={() => setShowOwnerCannotLeave(false)}
        onGoToSettings={() => {
          setShowOwnerCannotLeave(false);
          setServerSettingsTab(null);
          if (serverId) navigate(buildServerSettingsPath(serverId));
        }}
      />

      {/* New Channel Modal — the channel pane's "+ Add channel" is its entry
          point. Its description and privacy controls were inert (a literal ""
          and a no-op setter) and creation was hard-wired to isPrivate: true
          regardless; both are now real state, and the channel is scoped to the
          project whose CHAT group the "+" belongs to.

          The privacy control now does what it says, but it still STARTS private
          so the effective default is unchanged from before it worked — see the
          note on `newChannelPrivate`. `Layout.newChannelDefaults.test.ts` holds
          that line. */}
      <NewChannelModal
        isOpen={isNewChannelModalOpen}
        newChannelName={newChannelName}
        setNewChannelName={setNewChannelName}
        newChannelDescription={newChannelDescription}
        setNewChannelDescription={setNewChannelDescription}
        newAppChannelType={newChannelType}
        setNewAppChannelType={setNewChannelType}
        newChannelPrivate={newChannelPrivate}
        setNewChannelPrivate={setNewChannelPrivate}
        isCreatingChannel={isCreatingChannel}
        createChannelError={createChannelError}
        onSubmit={async (e) => {
          e.preventDefault();
          if (!newChannelName.trim() || isCreatingChannel) return;
          setIsCreatingChannel(true);
          setCreateChannelError(null);
          try {
            const featureMap: Record<string, string[]> = {
              agent: ['chat', 'agent'],
              chat: ['chat'],
            };
            const channelId = await unifiedCreateChannel({
              name: newChannelName.trim(),
              description: newChannelDescription.trim() || undefined,
              enabledFeatures: featureMap[newChannelType] || ['chat'],
              isPrivate: newChannelPrivate,
              projectId: newChannelProjectId ?? undefined,
              categoryId: (createInCategoryId && createInCategoryId !== '__uncategorized__') ? createInCategoryId : undefined,
            });
            if (channelId) {
              closeNewChannelModal();
              // Open the room that was just created — in the chat dock, for
              // its project, over whatever the user was looking at; a room is
              // not a page.
              useChatDockStore.getState().showChannel(channelId);
              closeMobileDrawer();
            } else {
              setCreateChannelError('Failed to create channel');
            }
          } catch (error) {
            console.error('Failed to create channel:', error);
            setCreateChannelError(error instanceof Error ? error.message : 'Failed to create channel');
          } finally {
            setIsCreatingChannel(false);
          }
        }}
        onClose={closeNewChannelModal}
      />

      {/* Invite Member Modal */}
      <InviteMemberModal
        isOpen={showInviteModal}
        onClose={() => setShowInviteModal(false)}
        serverId={currentServerId || ''}
        serverName={(currentServerId ? cloudServers.get(currentServerId)?.name : '') || connectionServerName || ''}
      />

      {/* Create Server Modal */}
      <CreateServerModal
        isOpen={showCreateServerModal}
        onClose={() => setShowCreateServerModal(false)}
        onCreated={(server: { id: string }) => {
          fetchCloudServers().then(() => {
            // Ensure currentServerId points to the newly created server
            // even after fetchCloudServers completes (prevents race with sync effect)
            setCurrentServerId(server.id);
          });
          setCurrentServerId(server.id);
          localStorage.setItem('last_server_id', server.id);
          navigate(`/server/${server.id}`);
        }}
      />

    </div>
    </ShellChromeProvider>
  );
};

export default Layout;
