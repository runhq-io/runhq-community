import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Globe, Terminal, FolderOpen, Plus, Layers, X, Server, RefreshCw, ExternalLink, MessageSquare, Users, Monitor, Bot, UserPlus, Play, Loader2, Workflow } from 'lucide-react';
import { WorkflowChannelView } from '@/components/workflow';
import { runControlLabel, runControlTitle, useWorkflowRunControlStore } from '@/stores/workflowRunControlStore';
import { TerminalViewport, type CoderChatProps } from './TerminalViewport';
import { WorkerFilesPanel } from './WorkerFilesPanel';
import { JobQueuedPanel } from './JobQueued';
import { SSHConsole } from './SSHConsole';
import { useAgentStore, useJobBrowser } from '@runhq/ui';
import { usePresenceStore } from '@runhq/ui';
import { useConnectionStore, useIsAdmin, useMayManageJob, useMayInteractWithJob } from '@runhq/ui';
import { JobPastConversation } from './JobPastConversation';
import { useServerStatusStore, useProjectBaseDir } from '@runhq/ui';
import { useIsMobile } from '../hooks/useIsMobile';
import type { Agent, Channel, WorkflowNode } from '@runhq/server-protocol';
import { normalizeTerminalTitle, terminalDisplayLabel } from '@runhq/server-protocol';
import { BrowserTabLabel, RemoteBrowserPane } from './remoteBrowser/RemoteBrowserPane';
import { PanelGroup, Panel, PanelResizeHandle } from 'react-resizable-panels';
import { JobAccessContext, useBrowserJobMember, useJobAccess, type JobAccess } from './remoteBrowser/jobAccess';
import { normalizePreviewUrlInput } from '../utils/previewUrl';
import { formatCost } from '../utils/formatCost';
import { getExpiring, setExpiring } from '../utils/expiringStorage';
import { getJobTab, setJobTab, getJobGraphVisible, setJobGraphVisible, getJobGraphPref } from '../utils/jobTabState';
import { rememberJobCoderPaneView, useJobCoderPaneChoice } from '../stores/coderPaneViewChoice';
import { pickJobLandingTab, isVirtualTabId, claudeAttachmentsByTerminal, reconcileInstances, useCoderTerminalChat, useInstanceStore } from '@runhq/ui';
import type { CoderTerminal } from '@runhq/ui';
import { useChannelStore } from '@runhq/ui';
import { useJobStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useNavigate } from 'react-router-dom';
import { buildServerSettingsAnchorPath, SERVER_SETTINGS_ANCHORS } from '../pages/serverPath';
import { CODER_SWITCH_STARTS_FROM } from '@runhq/server-protocol';
import { SwitchCoderModal } from './SwitchCoderModal';
import { AgentSprite } from './AgentSprite';
import { InviteAgentsModal } from './InviteAgentsModal';
import { UserContextMenu, useCanShowContextMenu } from './UserContextMenu';
import type { ContextMenuTarget } from './UserContextMenu';
import { TerminalTabMenu, TerminalTabTitleInput, type TerminalTabMenuState } from './TerminalTabRename';
import { isTextEditingKeyEvent } from '../lib/textEditingTarget';

interface ModalityInstance {
  instanceId: string;
  modalityType: 'terminal' | 'files' | 'claude-code';
  label: string;
  createdAt: number;
  lastActivityAt: number;
  state: Record<string, unknown>;
}

interface ModalityServerProps {
  agentId: string;
  jobId?: string; // Job ID (used for chat file operations)
  channel?: Channel; // When provided, enables unified mode (non-agent channels get chat + preview tools)
  isLocked?: boolean; // True when agent is working
  chatPanel?: React.ReactNode; // Custom chat panel for non-agent channels
  previewPanel?: React.ReactNode; // Custom preview panel
  tabBarRight?: React.ReactNode; // Optional content rendered on the far right of the tool tab bar
}

/** Startup tools that correspond to a real tool tab in this component. */
const TOOL_TABS = new Set(['terminal', 'files', 'ssh']);

const getIcon = (type: string) => {
  switch (type) {
    case 'browser': return Globe;
    case 'terminal': return Terminal;
    case 'files': return FolderOpen;
    case 'ssh': return Server;
    default: return Layers;
  }
};

/** The person-given name of a terminal tab (its session's `title`), or null. */
const terminalTitleOf = (instance: ModalityInstance): string | null =>
  normalizeTerminalTitle(instance.state?.title);

const getInstanceLabel = (instance: ModalityInstance): string => {
  const state = instance.state || {};

  if (instance.modalityType === 'terminal') {
    // Tab label precedence:
    //   0. The name the person gave the tab (right-click → Rename), if any.
    //   1. Running-process name (e.g. "claude", "node") — most informative.
    //   2. The session's label, run through terminalDisplayLabel(): system
    //      auto-generated ids (`terminal_chat`, `terminal_<n>`) are prettified
    //      to "Terminal" / "Terminal <n>" rather than leaked verbatim, while a
    //      genuine user/workflow custom label is passed through so multi-
    //      terminal setups stay distinguishable.
    //   3. cwd basename as a last-resort hint when label is missing.
    const title = terminalTitleOf(instance);
    if (title) return title;
    if (state.isRunning && state.currentCommand) {
      return state.currentCommand as string;
    }
    if (instance.label) return terminalDisplayLabel(instance.label);
    const cwd = state.cwd as string | undefined;
    if (cwd) {
      const parts = cwd.replace(/\\/g, '/').split('/');
      const dirName = parts[parts.length - 1];
      if (dirName && dirName !== 'root') return dirName;
    }
    return 'Terminal';
  }

  if (instance.modalityType === 'files') {
    return instance.label || 'Files';
  }

  return instance.label;
};

// SSH connection info for SSH tab display
interface SSHConnectionState {
  connected: boolean;
  host: string | null;
  username: string | null;
  port: number | null;
}

// SSH activity state - shows SSH tab when SSH tools are used, even if not connected
interface SSHActivityState {
  active: boolean; // True when SSH tool is being used or was recently used
  attemptedHost: string | null;
  attemptedUsername: string | null;
}

const AVATAR_COLORS = ['bg-blue-600', 'bg-green-600', 'bg-purple-600', 'bg-pink-600', 'bg-yellow-600', 'bg-red-600', 'bg-indigo-600', 'bg-teal-600'];
function getUserColor(userId: string) {
  const colorIndex = userId.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % AVATAR_COLORS.length;
  return AVATAR_COLORS[colorIndex];
}

interface ServerMember {
  user: { id: string; email: string | null; username?: string | null; name: string | null; avatarUrl: string | null };
  role: string;
}

/**
 * Run + show/hide-graph for a job's workflow.
 *
 * These two are one control: Run fires the graph the toggle reveals, so they
 * read as a single segmented unit. They used to live in the agent chat pane's
 * header; that pane is gone, and their home is now the LEFT end of the tool
 * tab bar — which is the header of the very pane the graph overlays — ahead
 * of the tabs. On the right they sat directly under the job header's status /
 * PR cluster and read as part of it; leading the bar keeps "run this job" in a
 * fixed spot no matter how many tools are open.
 *
 * Run is offered only when the job's graph has published a trigger to fire
 * (see workflowRunControlStore); the toggle is offered for any job.
 *
 * The button says what a press does. A job's coder is started once and
 * resumed every time after — the run itself decides which, from whether the
 * CLI holds the job's conversation — so once it does, the same press reads
 * "Resume": what the person looking at a job that has already been worked on
 * expects the button to say, and a promise the run keeps (a press labelled
 * Resume never starts the ticket over, because the label is the run's own
 * answer, fetched ahead of time — see JobRunGate.resumes).
 *
 * Exported for direct render tests; not intended for use outside this file.
 */
export const JobGraphControls: React.FC<{
  graphVisible: boolean;
  onToggleGraph: () => void;
  onRunWorkflow?: (() => void) | undefined;
  runWorkflowBusy?: boolean | undefined;
  runWorkflowDisabledReason?: string | undefined;
  runWorkflowError?: string | undefined;
  /** A press resumes the coder's existing conversation rather than starting one. */
  runWorkflowResumes?: boolean | undefined;
}> = ({ graphVisible, onToggleGraph, onRunWorkflow, runWorkflowBusy, runWorkflowDisabledReason, runWorkflowError, runWorkflowResumes }) => {
  const runDisabled = !!runWorkflowBusy || !!runWorkflowDisabledReason;
  const run = { resumes: runWorkflowResumes };
  return (
    <div className="flex items-center gap-1.5 shrink-0 pr-2">
      <div className={`flex items-center h-7 ${onRunWorkflow ? 'rounded-lg border border-slate-700 overflow-hidden' : ''}`}>
        {onRunWorkflow && (
          <button
            type="button"
            onClick={onRunWorkflow}
            disabled={runDisabled}
            aria-label={`${runControlLabel(run)} workflow`}
            aria-busy={!!runWorkflowBusy}
            title={runWorkflowDisabledReason ?? (runWorkflowBusy ? 'Run in progress…' : runControlTitle(run))}
            className="inline-flex items-center gap-1.5 h-full pl-2 pr-2.5 text-[13px] font-medium text-emerald-300 hover:bg-slate-700/60 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent transition-colors"
          >
            {runWorkflowBusy
              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
              : <Play className="w-3.5 h-3.5" />}
            <span>{runWorkflowBusy ? 'Running…' : runControlLabel(run)}</span>
          </button>
        )}
        {onRunWorkflow && <div className="w-px self-stretch bg-slate-700" />}
        <button
          type="button"
          onClick={onToggleGraph}
          aria-pressed={graphVisible}
          aria-label={graphVisible ? 'Hide workflow graph' : 'Show workflow graph'}
          className={`inline-flex items-center justify-center h-full w-7 hover:bg-slate-700/60 transition-colors ${onRunWorkflow ? '' : 'rounded-lg'} ${
            graphVisible ? 'text-blue-300' : 'text-slate-400 hover:text-slate-200'
          }`}
          title={graphVisible ? 'Hide graph' : 'Show graph'}
        >
          <Workflow className="w-3.5 h-3.5" />
        </button>
      </div>
      {/* The failure reads after the button that caused it, in the direction
          the bar flows (the group leads the bar, so the text trails it). */}
      {runWorkflowError && (
        <span className="text-rose-300 text-xs truncate max-w-[28rem]" role="alert" title={runWorkflowError}>
          Couldn’t {runControlLabel(run).toLowerCase()}: {runWorkflowError}
        </span>
      )}
    </div>
  );
};

/**
 * A chat surface plus this channel's member list. Only non-agent channels use
 * it (the multi-user `chatPanel` supplied by ChannelView); agent/job channels
 * have no chat pane at all, so `children` is the chat and is required.
 */
const ChatWithMembers: React.FC<{ agentId: string; children: React.ReactNode; hideMemberList?: boolean }> = ({ agentId, children, hideMemberList = false }) => {
  const isMobile = useIsMobile();
  const isAdmin = useIsAdmin();
  const [showMemberList, setShowMemberList] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);
  const canShowContextMenu = useCanShowContextMenu();

  // Presence (real-time connected users)
  const rawUsers = usePresenceStore((s) => s.users);
  const onlineUsers = Array.isArray(rawUsers) ? rawUsers : [];
  const onlineUserIds = useMemo(() => new Set(onlineUsers.map((u) => u.userId)), [onlineUsers]);

  // Server members (from cloud API)
  const wsId = useConnectionStore((s) => s.serverId);
  const [serverMembers, setServerMembers] = useState<ServerMember[]>([]);

  useEffect(() => {
    if (!wsId) return;
    let cancelled = false;
    window.server?.cloud?.getServerMembers(wsId).then((result: any) => {
      if (cancelled) return;
      if (result?.success && result.members) {
        const seen = new Set<string>();
        const deduped: typeof result.members = [];
        for (const m of result.members) {
          if (!seen.has(m.user.id)) {
            seen.add(m.user.id);
            deduped.push(m);
          }
        }
        setServerMembers(deduped.map((m: any) => ({
          user: {
            id: m.user.id,
            email: m.user.email || null,
            username: m.user.username || null,
            name: m.user.name || null,
            avatarUrl: m.user.avatarUrl || null,
          },
          role: m.role,
        })));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [wsId]);

  const serverMemberIds = useMemo(() => new Set(serverMembers.map((m) => m.user.id)), [serverMembers]);

  const onlineMembers = useMemo(() => {
    const members: ServerMember[] = [];
    for (const m of serverMembers) {
      if (onlineUserIds.has(m.user.id)) members.push(m);
    }
    for (const u of onlineUsers) {
      if (!serverMemberIds.has(u.userId)) {
        members.push({ user: { id: u.userId, name: u.name, email: null, avatarUrl: null }, role: 'guest' });
      }
    }
    return members;
  }, [serverMembers, onlineUsers, onlineUserIds, serverMemberIds]);

  const offlineMembers = useMemo(
    () => serverMembers.filter((m) => !onlineUserIds.has(m.user.id)),
    [serverMembers, onlineUserIds]
  );

  // Channel agents: per-channel membership
  const allChannels = useChannelStore((s) => s.channels);
  const currentChannel = allChannels.get(agentId);
  const isChatChannel = currentChannel?.enabledFeatures?.includes('chat') && !currentChannel?.enabledFeatures?.includes('agent');
  const channelAgentsList = useChannelStore((s) => s.channelAgents.get(agentId) || []);
  const fetchChannelAgents = useChannelStore((s) => s.fetchChannelAgents);
  const addAgentToChannelAction = useChannelStore((s) => s.addAgentToChannel);
  const removeAgentFromChannelAction = useChannelStore((s) => s.removeAgentFromChannel);
  const [showInviteModal, setShowInviteModal] = useState(false);

  // Fetch channel agents on mount for chat channels
  useEffect(() => {
    if (isChatChannel) {
      fetchChannelAgents(agentId);
    }
  }, [isChatChannel, agentId, fetchChannelAgents]);

  // Available agents to invite (all agent channels not already in this channel)
  const availableAgents = useMemo(() => {
    if (!isChatChannel) return [];
    const existingIds = new Set(channelAgentsList.map(a => a.id));
    const result: Channel[] = [];
    for (const [id, ch] of allChannels) {
      if (ch.enabledFeatures.includes('agent') && !existingIds.has(id)) {
        result.push(ch);
      }
    }
    return result;
  }, [isChatChannel, allChannels, channelAgentsList]);

  const agentMembers = useMemo(() => {
    return channelAgentsList.map(ch => ({
      id: ch.id,
      name: ch.name,
      character: ch.agentConfig?.character || 'bot',
      status: ch.agentRuntime?.status || 'idle',
    }));
  }, [channelAgentsList]);

  const renderMember = (member: ServerMember, isOnline: boolean) => {
    const memberName = member.user.username || member.user.name || member.user.email || 'Unknown';
    return (
      <div
        key={member.user.id}
        className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-slate-700/50 cursor-default select-none"
        onContextMenu={(e) => {
          e.preventDefault();
          if (!canShowContextMenu(member.user.id, member.role, serverMembers)) return;
          setContextMenu({ x: e.clientX, y: e.clientY, userId: member.user.id, userName: memberName, memberRole: member.role });
        }}
      >
        <div className="relative">
          <div className={`w-8 h-8 rounded-full ${getUserColor(member.user.id)} flex items-center justify-center ${!isOnline ? 'opacity-40' : ''}`}>
            <span className="text-white text-xs font-medium">
              {memberName.charAt(0).toUpperCase()}
            </span>
          </div>
          {isOnline && (
            <div className="absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-green-500 rounded-full border-2 border-slate-900" />
          )}
        </div>
        <span className={`text-sm truncate ${isOnline ? 'text-slate-300' : 'text-slate-500'}`}>
          {memberName}
        </span>
      </div>
    );
  };

  const memberListContent = (
    <>
      {onlineMembers.length > 0 && (
        <>
          <div className="px-2 pb-2">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              Online — {onlineMembers.length}
            </span>
          </div>
          {onlineMembers.map((m) => renderMember(m, true))}
        </>
      )}
      {offlineMembers.length > 0 && (
        <>
          <div className={`px-2 pb-2 ${onlineMembers.length > 0 || isChatChannel ? 'pt-4' : ''}`}>
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              Offline — {offlineMembers.length}
            </span>
          </div>
          {offlineMembers.map((m) => renderMember(m, false))}
        </>
      )}
    </>
  );

  return (
    <div className="h-full flex relative">
      {/* Chat area */}
      <div className="flex-1 min-w-0">
        {children}
      </div>

      {/* Member list - mobile: overlay, desktop: sidebar */}
      {!hideMemberList && (
        isMobile ? (
          showMemberList && (
            <div className="absolute inset-0 z-30 bg-slate-900 flex flex-col">
              <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700">
                <span className="text-sm font-semibold text-white">Members</span>
                <button
                  onClick={() => setShowMemberList(false)}
                  className="p-1.5 hover:bg-slate-700 rounded transition-colors"
                >
                  <X className="w-4 h-4 text-slate-400" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-2 pt-4">
                {memberListContent}
              </div>
            </div>
          )
        ) : (
          <div className="w-60 border-l border-slate-700 flex flex-col shrink-0">
            <div className="flex-1 overflow-y-auto px-2 pt-4">
              {memberListContent}
            </div>
          </div>
        )
      )}

      {/* Mobile: floating members toggle button */}
      {!hideMemberList && isMobile && !showMemberList && (
        <button
          onClick={() => setShowMemberList(true)}
          className="absolute top-2 right-2 z-20 p-1.5 bg-slate-800 rounded-md border border-slate-700 text-slate-400 hover:text-white"
          title="Show members"
        >
          <Users className="w-4 h-4" />
        </button>
      )}

      {/* Invite Agents Modal */}
      <InviteAgentsModal
        isOpen={showInviteModal}
        onClose={() => setShowInviteModal(false)}
        availableAgents={availableAgents}
        onAdd={(agentChannelId) => addAgentToChannelAction(agentId, agentChannelId)}
        onAddAll={() => {
          for (const agent of availableAgents) {
            addAgentToChannelAction(agentId, agent.id);
          }
        }}
      />

      {/* User context menu */}
      {contextMenu && (
        <UserContextMenu
          target={contextMenu}
          onClose={() => setContextMenu(null)}
          serverMembers={serverMembers}
        />
      )}
    </div>
  );
};

// Standalone full-height member sidebar (for layouts where members are outside the chat panel)
const MemberSidebar: React.FC<{ channelId?: string }> = ({ channelId }) => {
  const isAdmin = useIsAdmin();
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);
  const canShowContextMenu = useCanShowContextMenu();
  const rawUsers = usePresenceStore((s) => s.users);
  const onlineUsers = Array.isArray(rawUsers) ? rawUsers : [];
  const onlineUserIds = useMemo(() => new Set(onlineUsers.map((u) => u.userId)), [onlineUsers]);

  const wsId = useConnectionStore((s) => s.serverId);
  const [serverMembers, setServerMembers] = useState<ServerMember[]>([]);

  useEffect(() => {
    if (!wsId) return;
    let cancelled = false;
    window.server?.cloud?.getServerMembers(wsId).then((result: any) => {
      if (cancelled) return;
      if (result?.success && result.members) {
        const seen = new Set<string>();
        const deduped: typeof result.members = [];
        for (const m of result.members) {
          if (!seen.has(m.user.id)) { seen.add(m.user.id); deduped.push(m); }
        }
        setServerMembers(deduped.map((m: any) => ({
          user: { id: m.user.id, email: m.user.email || null, username: m.user.username || null, name: m.user.name || null, avatarUrl: m.user.avatarUrl || null },
          role: m.role,
        })));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [wsId]);

  const serverMemberIds = useMemo(() => new Set(serverMembers.map((m) => m.user.id)), [serverMembers]);

  const onlineMembers = useMemo(() => {
    const members: ServerMember[] = [];
    for (const m of serverMembers) {
      if (onlineUserIds.has(m.user.id)) members.push(m);
    }
    for (const u of onlineUsers) {
      if (!serverMemberIds.has(u.userId)) {
        members.push({ user: { id: u.userId, name: u.name, email: null, avatarUrl: null }, role: 'guest' });
      }
    }
    return members;
  }, [serverMembers, onlineUsers, onlineUserIds, serverMemberIds]);

  const offlineMembers = useMemo(
    () => serverMembers.filter((m) => !onlineUserIds.has(m.user.id)),
    [serverMembers, onlineUserIds]
  );

  // Channel agents
  const channels = useChannelStore((s) => s.channels);
  const currentCh = channelId ? channels.get(channelId) : undefined;
  const isChatChannel = currentCh?.enabledFeatures?.includes('chat') && !currentCh?.enabledFeatures?.includes('agent');
  const channelAgentsList = useChannelStore((s) => channelId ? s.channelAgents.get(channelId) || [] : []);
  const fetchChannelAgents = useChannelStore((s) => s.fetchChannelAgents);
  const addAgentToChannelAction = useChannelStore((s) => s.addAgentToChannel);
  const removeAgentFromChannelAction = useChannelStore((s) => s.removeAgentFromChannel);
  const [showInviteModal, setShowInviteModal] = useState(false);

  useEffect(() => {
    if (isChatChannel && channelId) {
      fetchChannelAgents(channelId);
    }
  }, [isChatChannel, channelId, fetchChannelAgents]);

  const availableAgents = useMemo(() => {
    if (!isChatChannel) return [];
    const existingIds = new Set(channelAgentsList.map(a => a.id));
    const result: Channel[] = [];
    for (const [id, ch] of channels) {
      if (ch.enabledFeatures.includes('agent') && !existingIds.has(id)) {
        result.push(ch);
      }
    }
    return result;
  }, [isChatChannel, channels, channelAgentsList]);

  const agentMembers = useMemo(() => {
    if (!isChatChannel) return [];
    return channelAgentsList.map(ch => ({
      id: ch.id,
      name: ch.name,
      character: ch.agentConfig?.character || 'bot',
      status: ch.agentRuntime?.status || 'idle',
    }));
  }, [isChatChannel, channelAgentsList]);

  const renderMember = (member: ServerMember, isOnline: boolean) => {
    const memberName = member.user.username || member.user.name || member.user.email || 'Unknown';
    return (
      <div
        key={member.user.id}
        className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-slate-700/50 cursor-default select-none"
        onContextMenu={(e) => {
          e.preventDefault();
          if (!canShowContextMenu(member.user.id, member.role, serverMembers)) return;
          setContextMenu({ x: e.clientX, y: e.clientY, userId: member.user.id, userName: memberName, memberRole: member.role });
        }}
      >
        <div className="relative">
          <div className={`w-8 h-8 rounded-full ${getUserColor(member.user.id)} flex items-center justify-center ${!isOnline ? 'opacity-40' : ''}`}>
            <span className="text-white text-xs font-medium">
              {memberName.charAt(0).toUpperCase()}
            </span>
          </div>
          {isOnline && (
            <div className="absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-green-500 rounded-full border-2 border-slate-900" />
          )}
        </div>
        <span className={`text-sm truncate ${isOnline ? 'text-slate-300' : 'text-slate-500'}`}>
          {memberName}
        </span>
      </div>
    );
  };

  return (
    <div className="w-60 border-l border-slate-700 flex flex-col shrink-0 h-full">
      <div className="flex-1 overflow-y-auto px-2 pt-4">
        {onlineMembers.length > 0 && (
          <>
            <div className="px-2 pb-2">
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
                Online — {onlineMembers.length}
              </span>
            </div>
            {onlineMembers.map((m) => renderMember(m, true))}
          </>
        )}
        {offlineMembers.length > 0 && (
          <>
            <div className={`px-2 pb-2 ${onlineMembers.length > 0 || isChatChannel ? 'pt-4' : ''}`}>
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
                Offline — {offlineMembers.length}
              </span>
            </div>
            {offlineMembers.map((m) => renderMember(m, false))}
          </>
        )}
      </div>
      {/* Invite Agents Modal */}
      <InviteAgentsModal
        isOpen={showInviteModal}
        onClose={() => setShowInviteModal(false)}
        availableAgents={availableAgents}
        onAdd={(agentChannelId) => channelId && addAgentToChannelAction(channelId, agentChannelId)}
        onAddAll={() => {
          for (const agent of availableAgents) {
            channelId && addAgentToChannelAction(channelId, agent.id);
          }
        }}
      />

      {/* User context menu */}
      {contextMenu && (
        <UserContextMenu
          target={contextMenu}
          onClose={() => setContextMenu(null)}
          serverMembers={serverMembers}
        />
      )}
    </div>
  );
};

const ModalityServerPanes: React.FC<ModalityServerProps> = ({
  agentId,
  jobId,
  channel,
  isLocked = false,
  chatPanel,
  previewPanel,
  tabBarRight,
}) => {
  const isMobile = useIsMobile();

  // The view this person asked for on this job's coder pane, if any.
  const coderPaneChoice = useJobCoderPaneChoice(jobId ?? null);

  // Look up the project's startingFolder to use as the file browser root
  const job = useJobStore((s) => jobId ? s.jobs.get(jobId) : undefined);
  const projectStartingFolder = useProjectStore((s) => {
    const projectId = job?.projectId;
    if (!projectId) return undefined;
    return s.projects.get(projectId)?.startingFolder;
  });
  const projectBaseDir = useProjectBaseDir();
  const filesRootPath = projectStartingFolder || projectBaseDir;

  // Compute total cost from conversation messages for this channel/agent
  const conversation = useAgentStore((s) => s.conversations.get(agentId));
  const totalCostCents = useMemo(() => {
    if (!conversation) return 0;
    return conversation.reduce((sum, msg) => sum + (msg.costCents || 0), 0);
  }, [conversation]);

  // Treat legacy 'terminal' channels as agent channels (terminal merged into agent)
  const hasAgent = channel ? (channel.enabledFeatures.includes('agent') || channel.enabledFeatures.includes('terminal')) : true;

  // Preview channel terminal: always create a terminal for preview channels.
  // If a start command is configured, run it automatically.
  const [previewTerminalId, setPreviewTerminalId] = useState<string | null>(null);
  const previewTerminalCreated = useRef(false);
  const hasPreviewFeature = channel ? (channel.enabledFeatures.includes('preview') || !!channel.previewUrl) : false;
  useEffect(() => {
    if (hasAgent || !hasPreviewFeature || previewTerminalCreated.current) return;
    previewTerminalCreated.current = true;
    const startCmd = channel?.agentConfig?.previewStartCommand;
    (async () => {
      try {
        if (startCmd) {
          // Create terminal + run start command in one shot
          const result = await window.server?.terminal?.runCommand(agentId, startCmd);
          if (result?.success && result.sessionId) {
            setPreviewTerminalId(result.sessionId);
          }
        } else {
          // Just create an empty terminal session
          const result = await window.server?.instance?.create?.(agentId, 'terminal');
          if (result?.instanceId) {
            setPreviewTerminalId(result.instanceId);
          }
        }
      } catch (err) {
        console.error('[ModalityServer] Failed to create preview terminal:', err);
      }
    })();
  }, [hasAgent, hasPreviewFeature, agentId, channel?.agentConfig?.previewStartCommand]);

  const [instances, setInstances] = useState<ModalityInstance[]>([]);
  const [instancesLoaded, setInstancesLoaded] = useState(false);
  const [activeInstanceId, setActiveInstanceIdState] = useState<string | null>(null);
  // The active tab as of the latest SELECTION, not the latest commit. The
  // instance listeners are registered once and read it to tell "the user is
  // on a tab" from "the pane is blank" — and a reply can land between a
  // selection and its commit. Mirrored by a post-commit effect it lied in that
  // window: switching jobs in this mounted pane resets the tab to null, and a
  // snapshot answering before the commit still read the PREVIOUS job's
  // terminal, took it for a tab the user had gone to, and disarmed the
  // landing — the new job's terminal sat unselected on a blank pane. So every
  // selection writes it here, together with the state.
  const activeInstanceIdRef = useRef<string | null>(null);
  const setActiveInstanceId = useCallback((id: string | null) => {
    activeInstanceIdRef.current = id;
    setActiveInstanceIdState(id);
  }, []);
  // Graph panel visibility — overlays the tool pane when on. Owned here
  // (this component owns the layout); surfaced as a toggle at the right of the
  // tool tab bar. Per-job and persisted; only meaningful when jobId is set
  // (a per-job workflow channel exists). Initialised from storage in the
  // agent-reset effect below.
  const [graphVisible, setGraphVisibleState] = useState(false);
  const [showAddMenu, setShowAddMenu] = useState(false);
  // The tab bar's spot for the active terminal's own controls (its
  // activity pill, conversation menu, find, clear) — so a job
  // pane is one bar, not a tab bar with the pane's header stacked under it.
  const [paneControlsSlot, setPaneControlsSlot] = useState<HTMLDivElement | null>(null);
  // The Claude Code chat needs its server-side session manager; a workspace can
  // switch it off. A confined (widget-origin) job has it too: its chat runs in
  // the job's sandbox, beside its terminal.
  const claudeCodeEnabled = useServerStatusStore((s) => s.features.claudeCodeTab === true);
  // A job the admission queue is holding has not started: no terminal output, no
  // chat, nothing to show. Read as three primitives rather than the job object
  // so this (large) component re-renders only when the wait itself changes.
  const jobQueued = useJobStore((s) => (jobId ? s.jobs.get(jobId)?.status === 'queued' : false));
  const jobQueuedAt = useJobStore((s) => (jobId ? s.jobs.get(jobId)?.queuedAt ?? null : null));
  const jobQueuedSummary = useJobStore((s) => (jobId ? s.jobs.get(jobId)?.statusSummary ?? null : null));
  // The queued panel offers a way to the admission-queue settings — the
  // thresholds the wait is governed by — to those who may change them (the same
  // gate Server settings › Jobs applies; everyone else would land on
  // "Access restricted"). The in-memory settings tab wins over the URL section
  // when the settings page mounts, so it is cleared before navigating.
  const navigate = useNavigate();
  const connectedServerId = useConnectionStore((s) => s.serverId);
  const canEditQueueSettings = useIsAdmin();
  const openQueueSettings = useCallback(() => {
    if (!connectedServerId) return;
    useAppStore.getState().setServerSettingsTab(null);
    navigate(buildServerSettingsAnchorPath(connectedServerId, SERVER_SETTINGS_ANCHORS.jobQueue));
  }, [connectedServerId, navigate]);
  const onOpenQueueSettings = canEditQueueSettings && connectedServerId ? openQueueSettings : undefined;
  const claudeCodeOfferable = claudeCodeEnabled;
  const [addMenuPosition, setAddMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const [sshConnection, setSSHConnection] = useState<SSHConnectionState>({
    connected: false,
    host: null,
    username: null,
    port: null,
  });
  const [sshActivity, setSSHActivity] = useState<SSHActivityState>({
    active: false,
    attemptedHost: null,
    attemptedUsername: null,
  });
  const addMenuRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Where the tool pane lands when the active tab disappears and no live
  // terminal is a better choice: the Files tab when this channel has
  // one, otherwise nothing (an empty pane). Held in a ref because the
  // instance:closed / ssh:disconnected listeners are registered once and must
  // not capture a stale value. Filled in by the effect beside `filesToolEnabled`.
  const fallbackToolTabRef = useRef<() => string | null>(() => null);
  const fallbackToolTab = useCallback(() => fallbackToolTabRef.current(), []);
  // Whether one of the instance-less tabs (see isVirtualTabId) has a surface
  // on the strip right now: a remembered Browser with no browser open, or a
  // Preview / SSH tab that is not there any more, names nothing the pane can
  // show. Held in a ref for the same reason as the fallback above. Filled in
  // by the effect beside `defaultTabs`.
  const virtualTabShownRef = useRef<(tabId: string, known: ModalityInstance[]) => boolean>(() => false);
  // Version counter: incremented on each loadInstances call so stale HTTP responses
  // (from concurrent mount + WS reconnect calls) are discarded instead of processed.
  const loadVersionRef = useRef(0);
  // Instance ids whose `instance:created` landed after the latest snapshot
  // request went out — the only ones a reply may legitimately be missing.
  const arrivedSinceLoadRef = useRef<Set<string>>(new Set());
  // True while a job is parked on the synchronous null default with NO
  // explicit saved tab choice — once instances load we land on the agent's
  // most-recently-active real tool. Set by the agent-id effect, consumed by
  // the first loadInstances resolve so a later WS-reconnect load can't yank
  // the user off a tab they navigated to.
  const landOnLatestToolPendingRef = useRef(false);
  // Guard against concurrent auto-create calls
  const autoCreatingRef = useRef(false);

  // Tab drag-and-drop reordering state
  const [tabOrder, setTabOrder] = useState<string[]>(() => {
    try {
      const saved = getExpiring(sessionStorage, `tool_tab_order_${agentId}`);
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  // Mouse-event-based tab drag refs (no re-renders during drag)
  const tabDragStartPos = useRef<{ x: number; y: number } | null>(null);
  const tabIsDragging = useRef(false);
  const tabCanStartDrag = useRef(false);
  const tabDragDelayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabJustDragged = useRef(false);
  const tabDropTargetRef = useRef<{ id: string; side: 'left' | 'right' } | null>(null);
  // Minimal state for visual updates during drag
  const [tabDraggedId, setTabDraggedId] = useState<string | null>(null);
  const [tabDragPos, setTabDragPos] = useState<{ x: number; y: number } | null>(null);
  const [tabDividerX, setTabDividerX] = useState<number | null>(null);
  const [tabDividerTop, setTabDividerTop] = useState<number | null>(null);
  const [tabDividerHeight, setTabDividerHeight] = useState<number | null>(null);

  // Get agent data to detect active modality
  const agent = useAgentStore(state => state.agents.get(agentId));
  const activeModality = agent?.activeModality;

  // The job's browser: the page a browser job works in, while it is open and after it used
  // one. The job is driven from its chat, so on a wide screen the page sits BESIDE the chat (a panel on the right,
  // folded away with its own button) rather than behind a tab of its own; on a phone, where the two cannot sit side
  // by side, it is the Browser tab. The live screen is the member's (RemoteBrowserPane follows jobAccess).
  const jobBrowser = useJobBrowser(jobId);
  // A job that may use the team browser carries `team` from the start; its tab shows once it uses it.
  const teamBrowser = jobBrowser?.team ?? null;
  const teamBrowserInUse = !!teamBrowser && (teamBrowser.tabs.length > 0 || !!teamBrowser.approval || !!teamBrowser.asking);
  const browserShown = !!jobBrowser?.drive || (jobBrowser?.steps ?? 0) > 0 || teamBrowserInUse;
  // What the job waits for at its browser (a person at the page, or a team member's OK), for the tab's dot.
  const browserWaitsFor = jobBrowser?.drive?.asking ?? teamBrowser?.asking ?? teamBrowser?.approval?.action ?? null;
  const browserShownRef = useRef(browserShown);
  browserShownRef.current = browserShown;
  const browserBeside = !isMobile;
  const browserBesideRef = useRef(browserBeside);
  browserBesideRef.current = browserBeside;
  // Whether there is something to see at the page now: a window or tab open, an errand under way on the member's
  // computer, or a person waited for there. A job that only used a browser earlier keeps the button, folded.
  const desktopErrand = jobBrowser?.desktop?.state;
  const browserLive = !!jobBrowser?.drive || (teamBrowser?.tabs.length ?? 0) > 0 || !!browserWaitsFor || desktopErrand === 'waiting' || desktopErrand === 'running';
  // Folded away (by the person, or for want of a page). It opens with the job when there is a page, unfolds when one
  // opens or the job needs someone there, and folds when the last page closes — on those changes only, so the person's
  // own fold or unfold holds in between.
  // Coming back to a job finds it as it was left (BROWSER_FOLDS: per job, while the app runs) — the person's own fold or
  // unfold included — unless its page came or went meanwhile; a job never seen opens folded unless it has a page.
  const remembered = (id: string | null | undefined, live: boolean) => {
    const was = id ? BROWSER_FOLDS.get(id) : undefined;
    return was && was.live === live ? was.folded : !live;
  };
  const [browserFolded, setBrowserFoldedState] = useState(() => (jobBrowser ? remembered(jobId, browserLive) : true));
  const browserLiveSeenRef = useRef<{ jobId: string | null; live: boolean } | null>(jobBrowser ? { jobId: jobId ?? null, live: browserLive } : null);
  const browserLiveRef = useRef(browserLive);
  browserLiveRef.current = browserLive;
  const setBrowserFolded = useCallback((next: boolean | ((folded: boolean) => boolean)) => {
    setBrowserFoldedState((prev) => {
      const folded = typeof next === 'function' ? next(prev) : next;
      if (jobId) BROWSER_FOLDS.set(jobId, { folded, live: browserLiveRef.current });
      return folded;
    });
  }, [jobId]);
  useEffect(() => {
    if (!jobBrowser) return;
    const seen = browserLiveSeenRef.current;
    if (!seen || seen.jobId !== (jobId ?? null)) setBrowserFolded(remembered(jobId, browserLive));
    else if (seen.live !== browserLive) setBrowserFolded(!browserLive);
    browserLiveSeenRef.current = { jobId: jobId ?? null, live: browserLive };
  }, [jobId, jobBrowser, browserLive, setBrowserFolded]);
  const browserBesideOpen = browserBeside && browserShown && !!jobId && !!jobBrowser && !browserFolded;

  // Close menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      // Check if click is inside the button container or the portal dropdown
      const isInsideButton = addMenuRef.current?.contains(target);
      const isInsideDropdown = (target as Element).closest?.('[data-add-menu-dropdown]');
      if (!isInsideButton && !isInsideDropdown) {
        setShowAddMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Reset state when agentId changes - restore saved tab or default intelligently
  useEffect(() => {
    // Seed from the workspace-wide index (hydrated by /api/init, kept fresh by
    // the same instance events this component listens to) so the agent's
    // terminals mount — and attach to their sessions — on this very commit,
    // rather than after the loadInstances round trip below. That fetch stays
    // the reconciling truth: what it no longer names is dropped, and the
    // job's landing tab is still decided from its reply.
    //
    // The coder terminal and the chat attached to it are seeded the same way:
    // they are what lets the coder pane open on Chat, and learning them from
    // the fetch alone put `claude:connect` a round trip and a render after the
    // click (traced at ~740 ms on the rig against ~100 ms for the first
    // commit). An index that does not know the job's coder (an older server's
    // init) reads as null here, exactly as before, until the fetch answers.
    const index = useInstanceStore.getState();
    const indexed = index.forAgent(agentId);
    setInstances(indexed);
    setCoderTerminal(index.coderTerminalFor(agentId));
    // Reset the loaded flag too: otherwise the redirect-if-missing effect
    // below would fire immediately with an empty `instances` array (stale
    // `instancesLoaded=true` from the previous channel) and decide every
    // saved terminal instance ID is "gone", kicking the user back to chat
    // before loadInstances has a chance to fetch the new channel's data.
    setInstancesLoaded(false);
    landOnLatestToolPendingRef.current = false;
    if (jobId) {
      // Job UI tab precedence on open:
      //  1. The tab the user *explicitly* chose for this job — durable across
      //     browser sessions (getJobTab). Always wins.
      //  2. Otherwise the agent's most-recently-active real tool, landed NOW
      //     from the index when it knows the agent's terminals — the pane
      //     (and the chat drawn in its terminal) shows on this commit instead
      //     of a round trip later. The fetch in loadInstances then only
      //     reconciles: it re-lands solely if this terminal is gone.
      //  3. With nothing indexed, land on null and stay armed: loadInstances
      //     (or the first `instance:created`) lands once a tool exists.
      // The graph is no longer a tab/landing target; it is an independent
      // per-job toggle (restored just below) that overlays the tool pane.
      const restored = getJobTab(jobId, agentId);
      setGraphVisibleState(getJobGraphVisible(jobId));
      if (restored) {
        setActiveInstanceId(restored);
      } else {
        const landing = pickJobLandingTab(indexed);
        if (landing) {
          landJobPane(landing);
        } else {
          setActiveInstanceId(null);
          landOnLatestToolPendingRef.current = true;
        }
      }
    } else {
      setGraphVisibleState(false);
      // Non-job views keep their existing per-session sessionStorage memory.
      const savedTab = getExpiring(sessionStorage, `modality_tab_${agentId}`);
      if (savedTab) {
        setActiveInstanceId(savedTab);
      } else if (hasAgent) {
        // Non-job agent channels: pick from startupTools config, fall back to
        // terminal. Only tools that actually have a tab count — a channel
        // configured before the agent chat pane was removed can still carry
        // `agent_chat`, which would otherwise select a tab that never renders.
        const startupTools = channel?.agentConfig?.startupTools;
        const defaultTool = startupTools?.find((t) => TOOL_TABS.has(t)) ?? 'terminal';
        setActiveInstanceId(`${agentId}_${defaultTool}`);
      } else {
        // Chat channels default to chat
        setActiveInstanceId(`${agentId}_chat`);
      }
    }
    setSSHConnection({ connected: false, host: null, username: null, port: null });
    setSSHActivity({ active: false, attemptedHost: null, attemptedUsername: null });
  }, [agentId, hasAgent]);

  // Persist active tab. Job UI uses a durable, per-job, explicit-only store
  // (see userSelectTab) so programmatic defaults/redirects never overwrite the
  // user's choice. Non-job views keep their per-session sessionStorage memory,
  // persisting on every change as before.
  useEffect(() => {
    if (activeInstanceId && agentId && !jobId) {
      setExpiring(sessionStorage, `modality_tab_${agentId}`, activeInstanceId);
    }
  }, [activeInstanceId, agentId, jobId]);

  // User-gesture tab selection: switch tabs AND, for jobs, durably remember
  // this as the user's explicit choice so it reopens on this tab next time
  // (even after a browser restart). Programmatic selection paths (init
  // default, redirect-when-missing, on-close fallback) intentionally call
  // setActiveInstanceId directly and do NOT persist.
  const userSelectTab = useCallback((id: string) => {
    setActiveInstanceId(id);
    if (jobId) {
      setJobTab(jobId, id);
      // Every tab in the job UI is a tool tab, and a tool tab takes over the
      // pane the graph overlays — so dismiss the graph and remember that for
      // this job (it is re-summoned from the tool tab bar's graph toggle).
      setGraphVisibleState(false);
      setJobGraphVisible(jobId, false);
    }
  }, [jobId]);

  // Land the job's pane on a tool — PROGRAMMATIC, so unlike `userSelectTab`
  // it is never remembered as the user's choice for this job: the landing is
  // recomputed each time the job is opened. The graph comes down with it for
  // the same reason a user's tab click brings it down — it overlays the tool
  // pane, and a landing that left it up would hide the tool it just opened.
  // An explicit "show graph" for this job is left alone.
  const landJobPane = useCallback((instanceId: string) => {
    setActiveInstanceId(instanceId);
    if (jobId && getJobGraphPref(jobId) !== true) {
      setGraphVisibleState(false);
      setJobGraphVisible(jobId, false);
    }
  }, [jobId]);

  // Toggle the graph panel. Persisted per-job so the choice survives reloads.
  // Independent of chat open/close and of which tool tab is active underneath.
  const toggleGraph = useCallback(() => {
    setGraphVisibleState(prev => {
      const next = !prev;
      if (jobId) setJobGraphVisible(jobId, next);
      return next;
    });
  }, [jobId]);

  // Run control for this job's workflow, published by the job's always-mounted
  // WorkflowChannelView (see workflowRunControlStore) — whether or not the
  // graph has been opened. Undefined when there is no job, or before the
  // workflow has loaded — the tool tab bar hides Run in both cases.
  const runWorkflowGate = useWorkflowRunControlStore(s => (jobId ? s.gates.get(jobId) : undefined));
  const requestRunWorkflow = useWorkflowRunControlStore(s => s.requestRun);

  // Running from the tool tab bar deliberately leaves the graph panel as the
  // user left it — Run is a shortcut precisely so you don't have to open the
  // canvas. A failed run therefore can't rely on the canvas's error banner
  // being on screen, so the error is surfaced in the tab bar instead whenever
  // the graph is hidden.
  const handleRunWorkflow = useCallback(() => {
    if (!jobId) return;
    requestRunWorkflow(jobId);
  }, [jobId, requestRunWorkflow]);
  // Running (resuming) a job is acting on it: its own people, or `manage_jobs` — the server's rule for the run route —
  // and never another member's browser job (only they instruct it).
  const mayInstructThisJob = useBrowserJobMember(job).mayInstruct;
  // Read-only to this viewer (another member's browser job, or a job they may only read): nothing that adds a tool —
  // a terminal opened here would be one more way to instruct the job.
  const jobAccess = useJobAccess();
  const mayManageJob = useMayManageJob(job) && mayInstructThisJob;

  // Persist tab order to sessionStorage
  useEffect(() => {
    if (agentId && tabOrder.length > 0) {
      setExpiring(sessionStorage, `tool_tab_order_${agentId}`, JSON.stringify(tabOrder));
    }
  }, [tabOrder, agentId]);

  // Reset tab order when agentId changes
  useEffect(() => {
    try {
      const saved = getExpiring(sessionStorage, `tool_tab_order_${agentId}`);
      setTabOrder(saved ? JSON.parse(saved) : []);
    } catch { setTabOrder([]); }
  }, [agentId]);

  // Redirect to an existing tab when the active instance goes missing
  // (e.g., terminal instance lost after server restart)
  useEffect(() => {
    if (!instancesLoaded || !activeInstanceId || !agentId) return;
    // Virtual tabs have no instance to look up (see isVirtualTabId) — running
    // one through the check below reads as "gone" and bounces the user away.
    if (isVirtualTabId(activeInstanceId, agentId)) return;
    // Active tab points to a real instance — check if it still exists
    const exists = instances.find(i => i.instanceId === activeInstanceId);
    if (!exists) {
      // The active tab pointed at a real instance that's gone — e.g. a
      // restored explicit terminal choice whose instance id didn't survive a
      // server restart. Prefer a live instance of the same kind, else the
      // Files tab when it exists, else null (an empty tool pane until the
      // agent's terminal_chat reappears — the graph is a separate toggle, not
      // a landing target). This is programmatic, so it must not overwrite the
      // user's remembered explicit choice.
      const terminalInstance = instances.find(i => i.modalityType === 'terminal');
      setActiveInstanceId(terminalInstance ? terminalInstance.instanceId : fallbackToolTab());
    }
  }, [instancesLoaded, instances, activeInstanceId, agentId]);

  // Load initial SSH status and subscribe to SSH events
  useEffect(() => {
    if (!agentId) return;

    // Load initial SSH status
    window.server?.ssh?.getStatus(agentId).then((status: SSHConnectionState) => {
      setSSHConnection(status);
      // Don't auto-switch to SSH tab - let user stay on their current tab
    }).catch(console.error);

    // Listen for SSH connected
    const unsubConnected = window.server?.ssh?.onConnected((data: { agentId: string; host: string; username: string; port: number }) => {
      if (data.agentId !== agentId) return;
      setSSHConnection({
        connected: true,
        host: data.host,
        username: data.username,
        port: data.port,
      });
      // Don't auto-switch to SSH tab - let user stay on their current tab
    });

    // Listen for SSH disconnected
    const unsubDisconnected = window.server?.ssh?.onDisconnected((data: { agentId: string }) => {
      if (data.agentId !== agentId) return;
      setSSHConnection({
        connected: false,
        host: null,
        username: null,
        port: null,
      });
      // If the SSH tab was active, fall back to a tool that still exists.
      if (activeInstanceIdRef.current === `${agentId}_ssh`) {
        setActiveInstanceId(fallbackToolTab());
      }
    });

    return () => {
      unsubConnected?.();
      unsubDisconnected?.();
    };
  }, [agentId]);

  // Listen for SSH tool usage (ssh_connect, ssh_run) to show SSH tab even before connected
  useEffect(() => {
    if (!agentId) return;

    // Listen for tool:start to detect SSH and browser activity
    const unsubToolStart = window.server?.agents?.onToolStart?.((data: { agentId: string; tool: { name: string; input?: Record<string, unknown> } }) => {
      if (data.agentId !== agentId) return;
      // Check if it's an SSH tool
      if (data.tool.name === 'ssh_connect' || data.tool.name === 'ssh_run') {
        const input = data.tool.input || {};
        setSSHActivity({
          active: true,
          attemptedHost: (input.host as string) || null,
          attemptedUsername: (input.username as string) || null,
        });
      }
    });

    return () => {
      unsubToolStart?.();
    };
  }, [agentId]);

  // Load instances on mount and listen for changes
  useEffect(() => {
    if (!agentId) return;

    const loadInstances = () => {
      // Each call increments the version. When the response arrives, we compare
      // against the current version — if a newer call was made in the meantime,
      // this response is stale and must be discarded. This prevents the race where
      // concurrent mount + WS-reconnect loadInstances calls each independently
      // see 0 terminals and both trigger auto-create.
      const version = ++loadVersionRef.current;
      // Only what is created from here on can be missing from this reply.
      arrivedSinceLoadRef.current = new Set();

      window.server?.instance?.getSnapshot(agentId).then(async ({ instances: loadedInstances, coderTerminal: loadedCoderTerminal }: { instances: ModalityInstance[]; coderTerminal: CoderTerminal | null }) => {
        // Discard stale response — a newer loadInstances call was made while this
        // HTTP request was in-flight, so this response reflects outdated server state.
        if (version !== loadVersionRef.current) {
          console.log(`[ModalityServer] Discarding stale loadInstances response (version ${version}, current ${loadVersionRef.current})`);
          return;
        }
        // The index is the live answer (it follows the job's workflow as it
        // changes — a coder switch); the fetch only fills in where the index
        // does not know. A reply that left before a switch and lands after it
        // must not put the old coder back. Where the index does not know
        // (an archived job — /api/init names live jobs only), it learns the
        // fetch's answer, so the job header reads it too once unarchived.
        useInstanceStore.getState().learnCoderTerminal(agentId, loadedCoderTerminal);
        setCoderTerminal(useInstanceStore.getState().coderTerminalFor(agentId) ?? loadedCoderTerminal);

        // Diagnostic: log what the server returned so we can trace orphaned-terminal bugs
        const terminals = loadedInstances.filter(i => i.modalityType === 'terminal');
        console.log(`[ModalityServer] loadInstances v${version} returned ${loadedInstances.length} instances (${terminals.length} terminals) for agent ${agentId}`, terminals.map(t => t.instanceId));

        // The server list is the truth; the only thing kept from before is an
        // instance created while this request was in flight (see
        // reconcileInstances). Anything else it no longer names — every id
        // from before a server restart — is gone, and stays gone.
        setInstances(prev => {
          const next = reconcileInstances(loadedInstances, prev, arrivedSinceLoadRef.current);
          const dropped = prev.filter(i => !next.some(n => n.instanceId === i.instanceId));
          if (dropped.length > 0) {
            console.log(`[ModalityServer] Dropping ${dropped.length} instance(s) the server no longer has:`, dropped.map(i => i.instanceId));
          }
          if (next.length > loadedInstances.length) {
            console.log(`[ModalityServer] Keeping ${next.length - loadedInstances.length} instance(s) created during the load:`, next.slice(loadedInstances.length).map(i => i.instanceId));
          }
          return next;
        });
        setInstancesLoaded(true);

        // Job UI: if the user has no explicit saved tab and is still on the
        // synchronous null default, land on the agent's most-recently-active
        // real tool — typically the pre-created `terminal_chat` it runs in,
        // or a terminal it opened during the run. `pickJobLandingTab` lands
        // only on terminals (`terminal_chat` included: a live PTY, never
        // blank), so this can never land on a blank pane.
        // Programmatic — must NOT persist via userSelectTab, so an explicit
        // user choice still wins and this recomputes each open. The pending
        // ref + still-on-default check ensure a later WS-reconnect load can't
        // yank the user off a tab they navigated to.
        if (jobId) {
          // A restored explicit choice that names an instance the server no
          // longer has — the terminal the user once clicked, torn down since
          // with the session (End Session, the deployed-jobs reaper) — is not
          // a choice any more. Treat it as none: re-arm the landing so the
          // pane lands on the agent's latest tool below, or, when there is
          // nothing yet, on the first tool that shows up — the terminal that
          // Resume creates. Left disarmed, that terminal appeared on the strip
          // with nothing selecting it, and the pane stayed blank until a
          // reload. Virtual tabs have no instance to be missing. The
          // remembered choice itself is left alone: the landing is
          // programmatic, and an explicit click still overwrites it.
          //
          // "Gone" is judged against what the pane can show, not the bare
          // reply: an instance created while the request was in flight is
          // missing from the reply and very much alive (see reconcileInstances
          // above). The workspace index has it, and so does the arrival set —
          // either is enough to keep the choice, and both make it a legal
          // landing target below.
          //
          // An instance-less tab is gone the same way when its surface is:
          // a Browser clicked in an earlier visit, with no browser open now,
          // restored onto a strip that has no Browser tab — the terminal
          // unselected beside it and the pane blank.
          const known = reconcileInstances(loadedInstances, useInstanceStore.getState().forAgent(agentId), arrivedSinceLoadRef.current);
          const restoredChoice = activeInstanceIdRef.current;
          const choiceShown = restoredChoice !== null && (
            isVirtualTabId(restoredChoice, agentId)
              ? virtualTabShownRef.current(restoredChoice, known)
              : known.some(i => i.instanceId === restoredChoice) || arrivedSinceLoadRef.current.has(restoredChoice)
          );
          if (!landOnLatestToolPendingRef.current && restoredChoice !== null && !choiceShown) {
            landOnLatestToolPendingRef.current = true;
            setActiveInstanceId(null);
          }
          if (landOnLatestToolPendingRef.current && activeInstanceIdRef.current !== null) {
            // The user got somewhere first — landing now would be a yank.
            landOnLatestToolPendingRef.current = false;
          } else if (landOnLatestToolPendingRef.current) {
            const landing = pickJobLandingTab(known);
            if (landing) {
              landJobPane(landing);
              landOnLatestToolPendingRef.current = false;
            }
            // No tool to land on: a job opened the moment it was created has
            // none until its coder starts one. STAY ARMED — the
            // `instance:created` listener lands on the first tool that shows
            // up, which is the difference between the job's terminal opening
            // by itself and a blank pane with a tab nobody selected.
          }
          return;
        }

        // Auto-select based on startupTools config order, falling back to the terminal
        const startupTools = channel?.agentConfig?.startupTools;
        const terminalInstance = loadedInstances.find(i => i.modalityType === 'terminal');

        if (startupTools?.length) {
          if (startupTools.includes('terminal') && terminalInstance) {
            setActiveInstanceId(terminalInstance.instanceId);
            return;
          }

          // Startup tools expect a terminal but none exists — auto-create one
          // (e.g., after server restart where in-memory terminal sessions were lost)
          if (startupTools.includes('terminal') && !terminalInstance && !autoCreatingRef.current) {
            console.log(`[ModalityServer] No terminal found, auto-creating (v${version})`);
            autoCreatingRef.current = true;
            try {
              const result = await window.server?.instance?.create?.(agentId, 'terminal', { ensureOne: true });
              console.log(`[ModalityServer] Auto-created terminal:`, result?.instanceId);
              if (result?.instanceId) {
                setActiveInstanceId(result.instanceId);
              }
            } catch (err) {
              console.error('[ModalityServer] Failed to auto-create startup terminal:', err);
            } finally {
              autoCreatingRef.current = false;
            }
            return;
          }
        } else if (terminalInstance) {
          // No startup config — legacy fallback: the terminal
          setActiveInstanceId(terminalInstance.instanceId);
        }
      }).catch((e: unknown) => {
        // Disarm so a later WS-reconnect load doesn't auto-switch tabs after
        // the initial load failed.
        landOnLatestToolPendingRef.current = false;
        console.error(e);
        setInstancesLoaded(true);
      });
    };

    // Load initial instances
    loadInstances();

    // Re-fetch instances when WS reconnects (fills gap from missed events)
    const unsubConnected = window.server?.connection?.onConnected(() => {
      console.log('[ModalityServer] WS reconnected, re-fetching instances');
      loadInstances();
    });

    // Listen for instance creation
    const unsubCreated = window.server?.instance?.onCreated(({ agentId: aid, instance }: { agentId: string; instance: ModalityInstance }) => {
      console.log(`[ModalityServer] instance:created event received`, { aid, agentId, instance });
      if (aid !== agentId) {
        console.log(`[ModalityServer] Ignoring - wrong agent (got ${aid}, expected ${agentId})`);
        return;
      }
      arrivedSinceLoadRef.current.add(instance.instanceId);
      setInstances(prev => {
        // Check if instance already exists - if so, update it instead of adding duplicate
        const existingIndex = prev.findIndex(i => i.instanceId === instance.instanceId);
        if (existingIndex >= 0) {
          // Update existing instance with new state
          console.log(`[ModalityServer] Updating existing instance ${instance.instanceId}`);
          const updated = [...prev];
          updated[existingIndex] = { ...updated[existingIndex], ...instance, lastActivityAt: Date.now() };
          return updated;
        }
        // New instance - add it
        console.log(`[ModalityServer] Adding new ${instance.modalityType} instance: ${instance.instanceId}`);

        // Auto-select if this is a new terminal and none currently exist
        // (e.g., after reinitialize cleared all instances and they're being recreated).
        // Skip in job UI: the loadInstances landing logic picks the agent's
        // working tool (JobCreator emits a terminal_chat instance:created
        // right after the channel mounts) — don't fight it here.
        const hasTerminal = prev.some(i => i.modalityType === 'terminal');
        if (!jobId && !hasTerminal && instance.modalityType === 'terminal') {
          setActiveInstanceId(instance.instanceId);
        }

        return [...prev, instance];
      });

      // The first tool of a job whose pane is still blank: land on it. Both
      // guards are what keeps this a LANDING rather than a follow — the flag
      // is cleared by whatever lands first, and an explicit tab choice fills
      // `activeInstanceId` before the instances are even fetched, so this
      // cannot pull anyone off a tab they are on.
      if (jobId && landOnLatestToolPendingRef.current && activeInstanceIdRef.current === null) {
        const landing = pickJobLandingTab([instance]);
        if (landing) {
          landJobPane(landing);
          landOnLatestToolPendingRef.current = false;
        }
      }
    });

    // Listen for instance closure
    const unsubClosed = window.server?.instance?.onClosed(({ agentId: aid, instanceId }: { agentId: string; instanceId: string }) => {
      if (aid !== agentId) return;
      setInstances(prev => {
        const newInstances = prev.filter(i => i.instanceId !== instanceId);
        // If we closed the active instance, select another or fall back:
        // a remaining terminal, else the Files tab when it exists,
        // else null (empty tool pane — the graph is a separate toggle, not a
        // landing target).
        if (activeInstanceIdRef.current === instanceId) {
          const terminal = newInstances.find(i => i.modalityType === 'terminal');
          const next = terminal?.instanceId || fallbackToolTab();
          // A job pane left with nothing to show — its last terminal reclaimed
          // by the deployed-jobs reaper, or End Session pressed — must land on
          // the next tool that appears, which is the terminal Resume creates.
          // Whatever the user had chosen is gone with the instance, so this
          // is the blank-pane-and-no-choice case the landing exists for; left
          // disarmed, that terminal sat unselected on the strip until a reload.
          if (jobId && next === null) landOnLatestToolPendingRef.current = true;
          setActiveInstanceId(next);
        }
        return newInstances;
      });
    });

    // Listen for state changes
    const unsubState = window.server?.instance?.onStateChanged(({ agentId: aid, instanceId, state }: { agentId: string; instanceId: string; state: Record<string, unknown> }) => {
      if (aid !== agentId) return;
      setInstances(prev => prev.map(i =>
        i.instanceId === instanceId ? { ...i, state, lastActivityAt: Date.now() } : i
      ));
    });

    return () => {
      unsubConnected?.();
      unsubCreated?.();
      unsubClosed?.();
      unsubState?.();
      autoCreatingRef.current = false;
    };
  }, [agentId, channel?.agentConfig?.startupTools]);

  // Brings the job's page into view: unfolds it beside the chat, or (on a phone) selects its tab. Programmatic, so not
  // remembered as the person's choice of tab.
  const bringBrowserForward = useCallback(() => {
    if (browserBesideRef.current) setBrowserFolded(false);
    else setActiveInstanceId(`${agentId}_browser`);
  }, [agentId]);

  // The job needs its member at the page (a sign-in, a code): its page comes forward, where they can do it.
  useEffect(() => {
    if (!jobId) return;
    return window.server?.remoteBrowser?.onNeedsYou?.((d: { jobId: string }) => {
      if (d.jobId === jobId) bringBrowserForward();
    });
  }, [jobId, bringBrowserForward]);

  // The team browser is opened by the job only when it meets something it cannot do on its own,
  // so its page comes forward the moment the job starts using it, and again each time the job waits for a person
  // there (a sign-in, a code, a team member's OK). Only on those changes: opening a job that already used it keeps the
  // tab the person was on unless the job is waiting for them there now, and switching away is respected until the job
  // needs them again. Not remembered as their choice (programmatic, like the needs-you event above).
  const teamBrowserSeenRef = useRef<{ jobId: string | null; inUse: boolean; waitsFor: string | null }>({ jobId: null, inUse: false, waitsFor: null });
  useEffect(() => {
    if (!jobBrowser) return;
    const seen = teamBrowserSeenRef.current;
    const waitsFor = teamBrowser ? (teamBrowser.asking ?? teamBrowser.approval?.action ?? null) : null;
    const known = seen.jobId === jobId;
    const startedUsing = known && teamBrowserInUse && !seen.inUse;
    const nowWaits = !!waitsFor && waitsFor !== (known ? seen.waitsFor : null);
    if (startedUsing || nowWaits) bringBrowserForward();
    teamBrowserSeenRef.current = { jobId: jobId ?? null, inUse: teamBrowserInUse, waitsFor };
  }, [jobId, jobBrowser, teamBrowser, teamBrowserInUse, bringBrowserForward]);

  const handleSelectInstance = useCallback((instanceId: string) => {
    // Only called from user tab clicks — treat as an explicit choice.
    userSelectTab(instanceId);
  }, [userSelectTab]);

  const handleCreateInstance = useCallback(async (type: 'terminal') => {
    try {
      if (type === 'terminal') {
        // Try to use instance API if available, otherwise log
        const result = await window.server?.instance?.create?.(agentId, type);
        if (result?.instanceId) {
          userSelectTab(result.instanceId);
        } else {
          // Terminal created when agent runs commands
          console.log('Terminal will be created when the agent runs terminal commands');
        }
      }
    } catch (err) {
      console.error('Failed to create instance:', err);
      alert(`Failed to create ${type}: ${err}`);
    }
  }, [agentId, userSelectTab]);

  // =========================================================================
  // The agent's conversation — the chat view of the job's coder terminal
  // =========================================================================
  //
  // There is no Claude Code tab. The job's coder terminal — the pane its agent
  // works in, named by the job's workflow (see `coderTerminal`) — has two views
  // (Formatted, and Terminal through the job's [⋯] menu) and may be attached to ONE chat session: a live
  // process this pane owns, or a read-only mirror of the conversation the
  // terminal's own coder is having. No other terminal gets the switch. The
  // attachment is server state — a `claude-code` instance bound to the
  // terminal by `state.terminalId` — so it is derived from the instance list
  // here, and every device viewing this channel sees the same attachment.
  //
  // The VIEW is not shared. Every job opens on Formatted, and what a person
  // picks from the menu is their own, for that job; the attachment is only what
  // the Formatted view renders. So one person opening the chat does not flip
  // another's pane, and choosing Terminal never closes a chat someone else is
  // reading. Moving the conversation itself — into the shell, or out of it — is
  // a separate, explicit action (`handToTerminal`, `takeOverClaude`).
  const claudeAttachments = useMemo(() => claudeAttachmentsByTerminal(instances), [instances]);
  const [coderTerminal, setCoderTerminal] = useState<CoderTerminal | null>(null);
  // The coder switch asked for from the Formatted view's composer: the coder to switch TO while its dialog is open.
  const [coderSwitch, setCoderSwitch] = useState<'claude' | 'codex' | null>(null);
  // The index follows the job's workflow live (a coder switch rewrites which
  // coder runs in the pane — see instanceStore's jobWorkflow:updated
  // listener); this pane's copy follows the index. Only a positive answer
  // moves it: an index that does not know this job's coder (an older
  // server's init) says nothing, and the fetch above stays the truth.
  const indexedCoderTerminal = useInstanceStore((s) => s.coderTerminals[agentId] ?? null);
  useEffect(() => {
    if (indexedCoderTerminal) setCoderTerminal(indexedCoderTerminal);
  }, [indexedCoderTerminal]);
  /** Fold a freshly created chat instance into the list before its event lands. */
  const adoptClaudeInstance = useCallback((instanceId: string, terminalId: string, claudeSessionId: string | null, kind: 'process' | 'mirror', coder: 'claude' | 'codex' = 'claude') => {
    // Created after any snapshot in flight was requested: a reply that
    // predates it must not drop it (see reconcileInstances).
    arrivedSinceLoadRef.current.add(instanceId);
    setInstances((prev) => {
      if (prev.some((i) => i.instanceId === instanceId)) return prev;
      return [...prev, {
        instanceId,
        modalityType: 'claude-code',
        label: coder === 'codex' ? 'Codex' : 'Claude Code',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        state: { terminalId, claudeSessionId, kind, coder },
      }];
    });
  }, []);

  const dropClaudeInstance = useCallback((instanceId: string) => {
    setInstances((prev) => prev.filter((i) => i.instanceId !== instanceId));
  }, []);

  // The actions that move the conversation between the coder terminal and
  // the Formatted view — shared with the native job screen (@runhq/ui).
  const coderTerminalChat = useCoderTerminalChat({
    agentId,
    coderTerminal,
    attachments: claudeAttachments,
    adoptInstance: adoptClaudeInstance,
    dropInstance: dropClaudeInstance,
    // Process → terminal at this person's request: their view follows.
    onHandedToTerminal: () => { if (jobId) rememberJobCoderPaneView(jobId, 'terminal'); },
  });
  const { pending: claudePending, errors: claudeErrors, setError: setClaudeError } = coderTerminalChat;

  /**
   * The agent-conversation side of one terminal pane — undefined for every
   * pane but the job's coder terminal, and where the chat is not offered.
   */
  const coderChatPropsFor = useCallback((instance: ModalityInstance): CoderChatProps | undefined => {
    if (!jobId || !claudeCodeOfferable || !coderTerminal || instance.label !== coderTerminal.label) return undefined;
    const terminalId = instance.instanceId;
    return {
      ownerId: agentId,
      jobId,
      coder: coderTerminal.kind,
      ownChoice: coderPaneChoice,
      launchMode: job?.coderLaunchMode,
      onViewChosen: (view) => rememberJobCoderPaneView(jobId, view),
      onReveal: () => userSelectTab(terminalId),
      onAutoOpenChat: (offer) => coderTerminalChat.autoOpenChat(terminalId, offer),
      attachment: claudeAttachments.get(terminalId) ?? null,
      pending: claudePending.has(terminalId),
      error: claudeErrors.get(terminalId) ?? null,
      onDismissError: () => setClaudeError(terminalId, null),
      onOpenChat: (offer) => coderTerminalChat.openChat(terminalId, offer),
      onHandToTerminal: () => coderTerminalChat.handToTerminal(terminalId),
      onTakeOver: () => coderTerminalChat.takeOver(terminalId),
      onStartNew: () => coderTerminalChat.switchConversation(terminalId, null),
      onResume: (claudeSessionId) => coderTerminalChat.switchConversation(terminalId, claudeSessionId),
      onReattach: (claudeSessionId, settings) => coderTerminalChat.switchConversation(terminalId, claudeSessionId, settings),
      // The job's coder switch — the composer's coder chip is its only way in.
      coderSwitch: { onSwitch: (to) => setCoderSwitch(to) },
    };
  }, [claudeCodeOfferable, coderTerminal, agentId, jobId, job?.coderLaunchMode, coderPaneChoice, userSelectTab, claudeAttachments, claudePending, claudeErrors, setClaudeError, coderTerminalChat]);


  const handleCloseInstance = useCallback(async (instanceId: string) => {
    try {
      await window.server?.instance?.close(agentId, instanceId);
    } catch (err) {
      console.error('Failed to close instance:', err);
    }
  }, [agentId]);

  // Naming a terminal tab (right-click → Rename / Reset name).
  const [terminalTabMenu, setTerminalTabMenu] = useState<TerminalTabMenuState | null>(null);
  const [renamingTerminalId, setRenamingTerminalId] = useState<string | null>(null);
  const closeTerminalTabMenu = useCallback(() => setTerminalTabMenu(null), []);
  const cancelTerminalRename = useCallback(() => setRenamingTerminalId(null), []);

  /**
   * Store a terminal tab's name — shown at once, then confirmed by the
   * server's `instance:stateChanged` (which every other client gets too). A
   * refused rename puts the previous name back.
   */
  const renameTerminal = useCallback(async (instanceId: string, title: string | null) => {
    const patchTitle = (next: string | null) => setInstances(prev => prev.map(i =>
      i.instanceId === instanceId ? { ...i, state: { ...i.state, title: next } } : i,
    ));
    const previous = terminalTitleOf(instances.find(i => i.instanceId === instanceId) ?? { state: {} } as ModalityInstance);
    const next = normalizeTerminalTitle(title);
    if (next === previous) return;
    patchTitle(next);
    try {
      await window.server?.instance?.rename(agentId, instanceId, next);
    } catch (err) {
      console.error('Failed to rename terminal:', err);
      patchTitle(previous);
    }
  }, [agentId, instances]);

  const commitTerminalRename = useCallback((instanceId: string, shownLabel: string, value: string) => {
    setRenamingTerminalId(null);
    const instance = instances.find(i => i.instanceId === instanceId);
    if (!instance) return;
    // Confirming the automatic label untouched is not naming the tab: it
    // would freeze "claude" there after claude exits.
    if (!terminalTitleOf(instance) && normalizeTerminalTitle(value) === shownLabel) return;
    void renameTerminal(instanceId, value);
  }, [instances, renameTerminal]);

  /**
   * Map a workflow node activation (double-click on the graph) to a tool tab.
   *
   * - `terminal` → most-recently-active terminal instance for this agent.
   *   We pick the newest by `lastActivityAt` so the user lands on the pane
   *   most likely showing the agent's current work.
   * - `chat` → virtual chat tab.
   * - `file` / `http` / `end` / `trigger` → no-op. Files is suppressed in
   *   job UI (project-level #files channel owns that surface), and the rest
   *   have no natural tool surface. The graph node stays selected and chat
   *   (pinned by default) carries the surrounding context.
   */
  const handleGraphNodeActivate = useCallback((node: WorkflowNode) => {
    switch (node.type) {
      case 'terminal': {
        const terminals = instances.filter(i => i.modalityType === 'terminal');
        if (terminals.length === 0) return;
        const latest = terminals.reduce((a, b) => (b.lastActivityAt > a.lastActivityAt ? b : a));
        // Jumping to a real tool tab from the graph is the user choosing to
        // view it — remember it as the last viewed tab for this job.
        userSelectTab(latest.instanceId);
        return;
      }
      default:
        // chat, file, http, end, trigger: nothing in the tool pane represents
        // these, so stay on the graph.
        return;
    }
  }, [instances, userSelectTab]);

  // Separate instances by type
  const terminalInstances = instances.filter(i => i.modalityType === 'terminal');
  const filesInstances = instances.filter(i => i.modalityType === 'files');
  const activeInstance = instances.find(i => i.instanceId === activeInstanceId);

  // Terminal auto-creation is handled server-side in agents.ts startup flow.
  // The server creates startup terminals and emits instance:created events,
  // which the client picks up via the onInstanceCreated listener above.

  // Files tab is opt-in: enabled when explicitly listed in startupTools, or when
  // the user adds it via the [+] menu in the current session.
  // Suppressed entirely in job UI — the project-level #files channel is the
  // canonical file browser; the job's terminal covers in-context access.
  const filesTabConfigured = channel?.agentConfig?.startupTools?.includes('files') ?? false;
  const [filesManuallyOpened, setFilesManuallyOpened] = useState(false);
  const filesToolEnabled = !jobId && (filesTabConfigured || filesManuallyOpened);

  const filesToolEnabledRef = useRef(filesToolEnabled);
  useEffect(() => { filesToolEnabledRef.current = filesToolEnabled; }, [filesToolEnabled]);
  useEffect(() => {
    fallbackToolTabRef.current = () => (filesToolEnabled ? `${agentId}_files` : null);
  }, [filesToolEnabled, agentId]);

  // Create a virtual "files" instance if none exists and files tool is enabled
  const hasFilesTab = filesInstances.length > 0;
  const virtualFilesInstance: ModalityInstance | null = (!hasFilesTab && filesToolEnabled) ? {
    instanceId: `${agentId}_files`,
    modalityType: 'files',
    label: 'Files',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    state: {},
  } : null;

  // Check if chat tab is active
  const isChatActive = activeInstanceId === `${agentId}_chat`;

  // Check if files tab is active (either real instance or virtual)
  // Also show files as fallback when the Browser tab is selected but the job has no browser window (any more)
  const browserSelectedButNoScreenshot = activeInstanceId === `${agentId}_browser` && !browserShown;
  const isFilesActive = activeInstanceId === `${agentId}_files` ||
    (activeInstance?.modalityType === 'files') ||
    (browserSelectedButNoScreenshot && filesToolEnabled);

  // Check if SSH tab is active
  const isSSHActive = activeInstanceId === `${agentId}_ssh`;

  // The Browser tab (phone only: on a wide screen the page sits beside the chat) is active, with a page to show in it.
  const isBrowserActive = activeInstanceId === `${agentId}_browser` && browserShown && !browserBeside;

  // Check if preview tab is active (for non-agent channels with preview)
  const isPreviewActive = activeInstanceId === `${agentId}_preview`;

  // Whether the graph panel is shown. The graph is no longer a tool tab — it
  // is a per-job toggle (see toggleGraph) that overlays the tool pane. Only
  // meaningful when tied to a job (the workflow run lives in a per-job
  // `wf-<jobId>` channel).
  const isGraphVisible = !!jobId && graphVisible;
  // Auto-open preview tab if channel has preview in its enabled features
  const [previewOpen, setPreviewOpen] = useState(() => {
    return !!channel && channel.enabledFeatures.includes('preview');
  });

  // Don't auto-switch to browser tab - let user stay on their current tab

  // =========================================================================
  // Tab ordering (must be before keyboard navigation effect)
  // =========================================================================

  // Build the list of currently visible tabs (in default order)
  type ToolTab = {
    id: string;
    type: 'files' | 'browser' | 'terminal' | 'preview' | 'ssh';
    instance?: ModalityInstance;
  };

  const defaultTabs = useMemo(() => {
    const tabs: ToolTab[] = [];
    // Collect instance-based tabs (browser + terminal) and sort by creation time
    const instanceTabs: (ToolTab & { createdAt: number })[] = [];
    // The job's browser window comes after the terminals it opened from (it opens on the job's first browser call).
    if (browserShown && !browserBeside) instanceTabs.push({ id: `${agentId}_browser`, type: 'browser', createdAt: Number.MAX_SAFE_INTEGER });
    for (const inst of terminalInstances) {
      instanceTabs.push({ id: inst.instanceId, type: 'terminal', instance: inst, createdAt: inst.createdAt });
    }
    instanceTabs.sort((a, b) => a.createdAt - b.createdAt);
    for (const tab of instanceTabs) {
      tabs.push(tab);
    }
    if (filesToolEnabled) {
      tabs.push({ id: `${agentId}_files`, type: 'files' });
    }
    if (previewOpen && previewPanel) tabs.push({ id: `${agentId}_preview`, type: 'preview' });
    if (sshActivity.active || sshConnection.connected) tabs.push({ id: `${agentId}_ssh`, type: 'ssh' });
    return tabs;
  }, [agentId, browserShown, browserBeside, terminalInstances, filesToolEnabled, previewOpen, previewPanel, sshActivity.active, sshConnection.connected]);

  // Mirrors the conditions `defaultTabs` puts each instance-less tab on the
  // strip under. The Browser: while the job has its browser window open, on a phone.
  useEffect(() => {
    virtualTabShownRef.current = (tabId) => {
      switch (tabId) {
        case `${agentId}_browser`: return browserShownRef.current && !browserBesideRef.current;
        case `${agentId}_files`: return filesToolEnabled;
        case `${agentId}_preview`: return previewOpen && !!previewPanel;
        case `${agentId}_ssh`: return sshActivity.active || sshConnection.connected;
        // The chat tab belongs to the preview layout; an agent's pane has none.
        case `${agentId}_chat`: return !hasAgent;
        default: return false;
      }
    };
  }, [agentId, filesToolEnabled, previewOpen, previewPanel, sshActivity.active, sshConnection.connected, hasAgent]);

  // Apply custom tab order (preserving only visible tabs, appending new ones at end)
  const orderedTabs = useMemo(() => {
    if (tabOrder.length === 0) return defaultTabs;
    const visibleIds = new Set(defaultTabs.map(t => t.id));
    const tabMap = new Map(defaultTabs.map(t => [t.id, t]));
    const ordered: ToolTab[] = [];
    for (const id of tabOrder) {
      const tab = tabMap.get(id);
      if (tab) {
        ordered.push(tab);
        visibleIds.delete(id);
      }
    }
    for (const tab of defaultTabs) {
      if (visibleIds.has(tab.id)) ordered.push(tab);
    }
    return ordered;
  }, [defaultTabs, tabOrder]);

  // A phone-width pane on its Browser tab, widened: the page now sits beside the chat, so the pane shows it there and
  // selects the first tool (not remembered as a choice), never a blank tool pane. On that change only — a Browser
  // restored from an earlier visit is judged by the landing above (virtualTabShownRef).
  const browserBesideBeforeRef = useRef(browserBeside);
  useEffect(() => {
    const widened = browserBeside && !browserBesideBeforeRef.current;
    browserBesideBeforeRef.current = browserBeside;
    if (!widened || activeInstanceIdRef.current !== `${agentId}_browser`) return;
    setBrowserFolded(false);
    setActiveInstanceId(orderedTabs[0]?.id ?? null);
  }, [browserBeside, agentId, orderedTabs, setActiveInstanceId]);

  // Ctrl+Shift+Left/Right to cycle tool tabs — except while typing in a text
  // field, where the same chord extends the selection by a word.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (isTextEditingKeyEvent(e)) return;
      e.preventDefault();

      // Build ordered list of visible tab IDs (matches tab bar render order)
      const tabIds = orderedTabs.map(t => t.id);

      if (tabIds.length === 0) return;
      const currentIndex = activeInstanceId ? tabIds.indexOf(activeInstanceId) : -1;
      let nextIndex: number;
      if (e.key === 'ArrowLeft') {
        nextIndex = currentIndex <= 0 ? tabIds.length - 1 : currentIndex - 1;
      } else {
        nextIndex = currentIndex >= tabIds.length - 1 ? 0 : currentIndex + 1;
      }
      userSelectTab(tabIds[nextIndex]);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [agentId, activeInstanceId, orderedTabs, userSelectTab]);

  // Mouse-event-based tab drag handler (mirrors Layout.tsx handleWsMouseDown)
  const handleTabMouseDown = useCallback((e: React.MouseEvent, tabId: string) => {
    if (e.button !== 0) return;
    // Don't initiate drag from close buttons
    if ((e.target as HTMLElement).closest('[data-tab-close]')) return;

    tabDragStartPos.current = { x: e.clientX, y: e.clientY };
    tabCanStartDrag.current = false;

    tabDragDelayTimer.current = setTimeout(() => {
      tabCanStartDrag.current = true;
    }, 150);

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!tabDragStartPos.current) return;
      const dx = moveEvent.clientX - tabDragStartPos.current.x;
      const dy = moveEvent.clientY - tabDragStartPos.current.y;

      if (!tabIsDragging.current && tabCanStartDrag.current && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
        tabIsDragging.current = true;
        setTabDraggedId(tabId);
        moveEvent.preventDefault();
      }

      if (tabIsDragging.current) {
        setTabDragPos({ x: moveEvent.clientX, y: moveEvent.clientY });
        moveEvent.preventDefault();

        const els = document.elementsFromPoint(moveEvent.clientX, moveEvent.clientY);
        const tabEl = els.find(el => el.getAttribute('data-tab-id')) as HTMLElement | undefined;
        const targetId = tabEl?.getAttribute('data-tab-id');

        if (targetId && targetId !== tabId && tabEl) {
          const rect = tabEl.getBoundingClientRect();
          const midX = rect.left + rect.width / 2;
          const side: 'left' | 'right' = moveEvent.clientX < midX ? 'left' : 'right';
          tabDropTargetRef.current = { id: targetId, side };
          setTabDividerX(side === 'left' ? rect.left : rect.right);
          setTabDividerTop(rect.top);
          setTabDividerHeight(rect.height);
        } else {
          tabDropTargetRef.current = null;
          setTabDividerX(null);
          setTabDividerTop(null);
          setTabDividerHeight(null);
        }
      }
    };

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      if (tabDragDelayTimer.current) clearTimeout(tabDragDelayTimer.current);

      const dropTarget = tabDropTargetRef.current;
      const fromId = tabId;
      const wasDragging = tabIsDragging.current;

      tabIsDragging.current = false;
      if (wasDragging) {
        tabJustDragged.current = true;
        requestAnimationFrame(() => { tabJustDragged.current = false; });
      }
      tabDragStartPos.current = null;
      tabDropTargetRef.current = null;
      setTabDraggedId(null);
      setTabDragPos(null);
      setTabDividerX(null);
      setTabDividerTop(null);
      setTabDividerHeight(null);

      if (!dropTarget || fromId === dropTarget.id) return;

      // Reorder
      const currentIds = orderedTabs.map(t => t.id);
      const fromIdx = currentIds.indexOf(fromId);
      const toIdx = currentIds.indexOf(dropTarget.id);
      if (fromIdx === -1 || toIdx === -1) return;

      const newOrder = [...currentIds];
      newOrder.splice(fromIdx, 1);
      const adjustedToIdx = newOrder.indexOf(dropTarget.id);
      const insertIdx = dropTarget.side === 'left' ? adjustedToIdx : adjustedToIdx + 1;
      newOrder.splice(insertIdx, 0, fromId);
      setTabOrder(newOrder);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [orderedTabs]);

  // Render a single tab button with mouse-event drag support
  const renderTab = (tab: ToolTab) => {
    const isBeingDragged = tabDraggedId === tab.id;

    switch (tab.type) {
      case 'files':
        return (
          <button
            key={tab.id}
            data-tab-id={tab.id}
            onMouseDown={(e) => handleTabMouseDown(e, tab.id)}
            onClick={() => { if (!tabJustDragged.current) userSelectTab(`${agentId}_files`); }}
            className={`relative flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              isFilesActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            } ${isBeingDragged ? 'opacity-50' : ''}`}
            title="Files"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            {activeModality === 'files' && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
            )}
            Files
          </button>
        );

      case 'terminal': {
        const instance = tab.instance!;
        const isActive = instance.instanceId === activeInstanceId && !isFilesActive;
        const isAgentUsing = activeModality === 'terminal';
        const shownLabel = getInstanceLabel(instance);
        const tabClass = `relative group flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 ${
          isActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
        } ${isBeingDragged ? 'opacity-50' : ''}`;
        // While being named the tab is a plain row, not a button: a text
        // field inside a <button> loses Space to the button's click.
        if (renamingTerminalId === instance.instanceId) {
          return (
            <div key={tab.id} data-tab-id={tab.id} className={tabClass}>
              <Terminal className="w-3.5 h-3.5" />
              <TerminalTabTitleInput
                initial={shownLabel}
                onCommit={(value) => commitTerminalRename(instance.instanceId, shownLabel, value)}
                onCancel={cancelTerminalRename}
              />
            </div>
          );
        }
        return (
          <button
            key={tab.id}
            data-tab-id={tab.id}
            onMouseDown={(e) => handleTabMouseDown(e, tab.id)}
            onClick={() => { if (!tabJustDragged.current) handleSelectInstance(instance.instanceId); }}
            onContextMenu={(e) => {
              e.preventDefault();
              setTerminalTabMenu({ instanceId: instance.instanceId, x: e.clientX, y: e.clientY, title: terminalTitleOf(instance) });
            }}
            className={tabClass}
            title={(instance.state?.cwd as string) || instance.label}
          >
            <Terminal className="w-3.5 h-3.5" />
            {isAgentUsing && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
            )}
            <span className="truncate max-w-[80px]">{shownLabel}</span>
            <span
              data-tab-close
              onClick={(e) => { e.stopPropagation(); handleCloseInstance(instance.instanceId); }}
              className="ml-0.5 rounded p-0.5 text-slate-500 transition-colors hover:bg-slate-700 hover:text-slate-200"
              title="Close"
            >
              <X className="w-3 h-3" />
            </span>
          </button>
        );
      }

      case 'preview':
        return (
          <button
            key={tab.id}
            data-tab-id={tab.id}
            onMouseDown={(e) => handleTabMouseDown(e, tab.id)}
            onClick={() => { if (!tabJustDragged.current) userSelectTab(`${agentId}_preview`); }}
            className={`relative group flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              isPreviewActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            } ${isBeingDragged ? 'opacity-50' : ''}`}
            title="Preview"
          >
            <Monitor className="w-3.5 h-3.5" />
            Preview
            <span
              data-tab-close
              onClick={(e) => { e.stopPropagation(); setPreviewOpen(false); setActiveInstanceId(pickJobLandingTab(instances) ?? fallbackToolTab()); }}
              className="ml-0.5 rounded p-0.5 text-slate-500 transition-colors hover:bg-slate-700 hover:text-slate-200"
              title="Close preview"
            >
              <X className="w-3 h-3" />
            </span>
          </button>
        );

      case 'ssh':
        return (
          <div
            key={tab.id}
            data-tab-id={tab.id}
            onMouseDown={(e) => handleTabMouseDown(e, tab.id)}
            onClick={() => { if (!tabJustDragged.current) userSelectTab(`${agentId}_ssh`); }}
            className={`
              relative flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium border-b-2 transition-colors shrink-0
              ${isSSHActive
                ? 'text-slate-100 border-blue-300'
                : 'text-slate-400 border-transparent hover:text-slate-200'}
              ${isBeingDragged ? 'opacity-50' : ''}
            `}
            title={sshConnection.host ? `SSH: ${sshConnection.username}@${sshConnection.host}:${sshConnection.port}` : (sshActivity.attemptedHost ? `SSH: ${sshActivity.attemptedUsername}@${sshActivity.attemptedHost}` : 'SSH Console')}
          >
            <Server className={`w-3.5 h-3.5 shrink-0 ${sshConnection.connected ? 'text-cyan-400' : 'text-yellow-400'}`} />
            {activeModality === 'ssh' && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
            )}
            <span className="truncate max-w-[80px]">SSH</span>
            {sshConnection.connected && (
              <button
                data-tab-close
                onClick={(e) => { e.stopPropagation(); window.server?.ssh?.disconnect(agentId); }}
                className="ml-0.5 rounded p-0.5 text-slate-500 transition-colors hover:bg-slate-700 hover:text-slate-200"
                title="Disconnect SSH"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        );
    }
  };

  /**
   * The "+" that adds a tool tab, with its dropdown. One definition for both
   * the desktop and the mobile tab bar: the mobile bar had none at all, which
   * left the Claude Code chat — built for phones — unreachable on a phone.
   */
  const renderAddMenu = () => (
    <>
      {/* Add button - inline with tabs */}
      {!isLocked && (
        <div className="shrink-0 ml-1 self-center" ref={addMenuRef}>
          <button
            ref={addButtonRef}
            onClick={() => {
              if (!showAddMenu && addButtonRef.current) {
                const rect = addButtonRef.current.getBoundingClientRect();
                setAddMenuPosition({ top: rect.bottom + 4, left: rect.left });
              }
              setShowAddMenu(!showAddMenu);
            }}
            className="flex items-center justify-center w-7 h-7 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
            title="Add tool"
            aria-label="Add tool"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
      )}
      {/* Add menu dropdown - rendered via portal to escape overflow */}
      {showAddMenu && addMenuPosition && createPortal(
        <div
          data-add-menu-dropdown
          className="fixed py-1 bg-slate-800 rounded-lg shadow-xl border border-slate-700 z-[9999] min-w-[10rem]"
          style={{ top: addMenuPosition.top, left: addMenuPosition.left }}
        >
          <button
            onClick={() => { handleCreateInstance('terminal'); setShowAddMenu(false); }}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-700/60 transition-colors"
          >
            <Terminal className="w-4 h-4 text-slate-400" />
            Terminal
          </button>
          {!filesToolEnabled && !jobId && (
            <button
              onClick={() => { setFilesManuallyOpened(true); userSelectTab(`${agentId}_files`); setShowAddMenu(false); }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-700/60 transition-colors"
            >
              <FolderOpen className="w-4 h-4 text-slate-400" />
              Files
            </button>
          )}
          {previewPanel && !previewOpen && (
            <button
              onClick={() => { setPreviewOpen(true); userSelectTab(`${agentId}_preview`); setShowAddMenu(false); }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-700/60 transition-colors"
            >
              <Monitor className="w-4 h-4 text-slate-400" />
              Preview
            </button>
          )}
        </div>,
        document.body
      )}
    </>
  );

  const renderToolsTabBar = () => {
    // Resolve dragged tab info for the floating preview pill
    const draggedTab = tabDraggedId ? orderedTabs.find(t => t.id === tabDraggedId) : null;
    const DragIcon = draggedTab ? (() => {
      switch (draggedTab.type) {
        case 'files': return FolderOpen;
        case 'browser': return Globe;
        case 'terminal': return Terminal;
        case 'preview': return Monitor;
        case 'ssh': return Server;
        default: return Layers;
      }
    })() : null;
    const dragLabel = draggedTab ? (
      draggedTab.type === 'terminal' && draggedTab.instance
        ? getInstanceLabel(draggedTab.instance)
        : draggedTab.type.charAt(0).toUpperCase() + draggedTab.type.slice(1)
    ) : '';

    return (
      // The bar owns its height. It used to take the height of its tallest
      // child — a tab — so with no tool open it collapsed to the 24px "+"
      // button and the Run/graph cluster sat flush against its borders.
      // Tabs stretch to the bar so the active underline stays on its edge.
      <div className="flex items-center h-10 border-b border-slate-700/70 px-2 shrink-0 bg-slate-900">
        {/* Run + graph toggle for this job's workflow lead the bar — see
            JobGraphControls. */}
        {jobId && (
          <JobGraphControls
            graphVisible={graphVisible}
            onToggleGraph={toggleGraph}
            onRunWorkflow={runWorkflowGate?.triggerNodeId && mayManageJob ? handleRunWorkflow : undefined}
            runWorkflowBusy={runWorkflowGate?.busy}
            runWorkflowDisabledReason={runWorkflowGate?.disabledReason}
            runWorkflowError={graphVisible ? undefined : runWorkflowGate?.error}
            runWorkflowResumes={runWorkflowGate?.resumes}
          />
        )}

        <div className="flex-1 flex items-stretch min-w-0 overflow-x-auto" style={{ WebkitOverflowScrolling: 'touch' }}>
          {orderedTabs.map(renderTab)}

          {!jobAccess.readOnly && renderAddMenu()}
        </div>

        {/* The job's page, beside the chat: shows or folds it. Where the Browser tab used to be, and like a tab it is
            underlined while the page is in view. */}
        {browserBeside && browserShown && jobId && jobBrowser && (
          <button
            type="button"
            onClick={() => setBrowserFolded((folded) => !folded)}
            aria-pressed={browserBesideOpen}
            className={`relative flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              browserBesideOpen ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
            title={browserWaitsFor ?? jobBrowser.drive?.url ?? undefined}
            data-testid="job-browser-toggle"
          >
            <Globe className="w-3.5 h-3.5" />
            {browserWaitsFor ? (
              <span className="w-1.5 h-1.5 rounded-full bg-amber-300 animate-pulse" />
            ) : (
              activeModality === 'browser' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
            )}
            <BrowserTabLabel />
          </button>
        )}

        {/* The active terminal's controls land here — see paneControlsSlot. */}
        <div ref={setPaneControlsSlot} className="flex items-center shrink-0 pl-2 empty:hidden" />

        {/* Total job cost — far right of tab bar */}
        {totalCostCents > 0 && (
          <span className="flex items-center gap-1 text-xs text-slate-400 tabular-nums shrink-0 px-2 whitespace-nowrap" title="Total API cost for this job">
            {formatCost(totalCostCents)}
          </span>
        )}

        {/* Caller-supplied right-side actions (e.g. job status + view-task in JobView) */}
        {tabBarRight && (
          <div className="flex items-center gap-1 shrink-0 pl-2">
            {tabBarRight}
          </div>
        )}

        {/* Tab drag divider line */}
        {tabDraggedId && tabDividerX !== null && tabDividerTop !== null && tabDividerHeight !== null && createPortal(
          <div
            className="fixed w-0.5 bg-blue-300 rounded-full pointer-events-none z-[9999]"
            style={{
              left: tabDividerX - 1,
              top: tabDividerTop + 2,
              height: tabDividerHeight - 4,
            }}
          />,
          document.body
        )}

        {/* Tab drag preview pill */}
        {tabDraggedId && tabDragPos && DragIcon && createPortal(
          <div
            className="fixed pointer-events-none z-[9999] flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 rounded-md shadow-lg border border-slate-600 text-xs text-white opacity-90"
            style={{ left: tabDragPos.x + 10, top: tabDragPos.y + 10 }}
          >
            <DragIcon className="w-3.5 h-3.5" />
            <span className="truncate max-w-[80px]">{dragLabel}</span>
          </div>,
          document.body
        )}

        {terminalTabMenu && (
          <TerminalTabMenu
            menu={terminalTabMenu}
            onClose={closeTerminalTabMenu}
            onRename={setRenamingTerminalId}
            onResetName={(id) => { void renameTerminal(id, null); }}
          />
        )}
      </div>
    );
  };

  const renderToolsContent = () => (
    <div className="h-full relative overflow-hidden">
      {/* Queued panel — the BOTTOM layer, so it fills the pane exactly while the
          pane has nothing else to show, and any tab the user opens (or the
          graph, at z-20) simply paints over it. A queued job is not running, so
          the pane's job is to explain the wait rather than sit empty. */}
      {jobQueued && (
        <div className="absolute inset-0">
          <JobQueuedPanel queuedAt={jobQueuedAt} statusSummary={jobQueuedSummary} onOpenQueueSettings={onOpenQueueSettings} />
        </div>
      )}
      {/* No live terminal on a job — its session ended, or this viewer may not
          reach it: the conversation it had, read from its transcript, where
          the pane used to sit blank. The BOTTOM layer too, so a tool the
          person opens (or the terminal Resume brings back) paints over it. */}
      {job && instancesLoaded && terminalInstances.length === 0 && !jobQueued && (
        <div className="absolute inset-0">
          <JobPastConversation
            job={job}
            run={runWorkflowGate?.triggerNodeId ? {
              resumes: !!runWorkflowGate.resumes,
              onRun: handleRunWorkflow,
              busy: !!runWorkflowGate.busy,
              disabledReason: runWorkflowGate.disabledReason,
              error: runWorkflowGate.error,
            } : undefined}
          />
        </div>
      )}
      {/* Files panel — mounted only when the Files tab is enabled */}
      {filesToolEnabled && (
        <div className={`absolute inset-0 ${isFilesActive ? '' : 'hidden'}`}>
          <WorkerFilesPanel key={agentId} agentId={agentId} serverId={agent?.serverId} rootPath={filesRootPath} />
        </div>
      )}
      {/* Graph (workflow) panel — per-job; only mounted when this view has a
          jobId (the workflow run is scoped to a single job). Toggled from the
          tool tab bar; when shown it overlays (z-20) and replaces the
          tool pane. Always mounted: it owns the job's Run gate. It builds
          its canvas only once the graph is first shown, then keeps it so
          the canvas state survives toggling. */}
      {jobId && (
        <div className={`absolute inset-0 z-20 ${isGraphVisible ? '' : 'hidden'}`}>
          <WorkflowChannelView key={jobId} jobId={jobId} shown={isGraphVisible} onNodeActivate={handleGraphNodeActivate} />
        </div>
      )}
      {/* Preview panel - mounted when preview is open */}
      {isPreviewActive && previewPanel && (
        <div className="absolute inset-0">
          {previewPanel}
        </div>
      )}
      {/* SSH Console - mounted when SSH is active (tool used) or connected, visibility toggled */}
      {(sshActivity.active || sshConnection.connected) && (
        <div className={`absolute inset-0 ${isSSHActive ? '' : 'hidden'}`}>
          <SSHConsole key={`${agentId}_ssh`} agentId={agentId} isActive={isSSHActive} />
        </div>
      )}
      {/* Terminal instances - use 'invisible' not 'hidden' for xterm dimensions */}
      {terminalInstances.map((instance) => {
        const isTerminalActive = instance.instanceId === activeInstanceId && !isFilesActive && !isSSHActive && !isBrowserActive && !isPreviewActive;
        return (
          <div key={instance.instanceId} className={`absolute inset-0 ${isTerminalActive ? '' : 'invisible'}`}>
            <TerminalViewport
              terminalId={instance.instanceId}
              isActive={isTerminalActive}
              startupCommand={channel?.agentConfig?.startingCommand || channel?.agentConfig?.previewStartCommand}
              coderChat={coderChatPropsFor(instance)}
              headerSlot={isTerminalActive && !isGraphVisible ? paneControlsSlot : null}
            />
          </div>
        );
      })}
    </div>
  );

  // The coder switch dialog, asked for from the Formatted view's composer.
  // Rendered in EVERY layout below (portalled to <body>): the chip lives on
  // the job's coder pane, which is the agent-channel layout, so a dialog
  // rendered only by the chat-only branch would never appear where the chip
  // is. Same dialog the job header's ⋯ menu opens.
  const coderSwitchModal = coderSwitch && coderTerminal && jobId && job ? (
    <SwitchCoderModal
      jobId={jobId}
      from={coderTerminal.kind}
      to={coderSwitch}
      willStart={CODER_SWITCH_STARTS_FROM.has(job.status)}
      onClose={() => setCoderSwitch(null)}
    />
  ) : null;

  // =========================================================================
  // LAYOUT: Agent channel — the tool pane, full width.
  // On mobile: the same tools as a tabbed layout.
  // ==========================================================================
  if (hasAgent) {
    // Mobile: tabbed layout — respect startupTools config for which tabs to show
    if (isMobile) {
      return (
        <div className="h-full flex flex-col bg-slate-900 overflow-hidden">
          {/* Tab bar — fixed height, same reason as the desktop bar below. */}
          <div className="flex items-center h-10 border-b border-slate-700/70 px-2 shrink-0 bg-slate-900">
            {/* Run + graph toggle lead the bar, as on desktop. */}
            {jobId && (
              <JobGraphControls
                graphVisible={graphVisible}
                onToggleGraph={toggleGraph}
                onRunWorkflow={runWorkflowGate?.triggerNodeId && mayManageJob ? handleRunWorkflow : undefined}
                runWorkflowBusy={runWorkflowGate?.busy}
                runWorkflowDisabledReason={runWorkflowGate?.disabledReason}
                runWorkflowError={graphVisible ? undefined : runWorkflowGate?.error}
                runWorkflowResumes={runWorkflowGate?.resumes}
              />
            )}
            <div className="flex-1 flex items-stretch min-w-0 overflow-x-auto" style={{ WebkitOverflowScrolling: 'touch' }}>
              {/* Tool tabs — use orderedTabs (same as desktop) for consistent ordering */}
              {orderedTabs.map((tab) => {
                if (tab.type === 'files') {
                  return (
                    <button
                      key={tab.id}
                      onClick={() => userSelectTab(`${agentId}_files`)}
                      className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
                        isFilesActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      Files
                    </button>
                  );
                }
                if (tab.type === 'browser') {
                  return (
                    <button
                      key={tab.id}
                      onClick={() => userSelectTab(`${agentId}_browser`)}
                      className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
                        isBrowserActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <BrowserTabLabel />
                    </button>
                  );
                }
                if (tab.type === 'terminal' && tab.instance) {
                  return (
                    <button
                      key={tab.id}
                      onClick={() => handleSelectInstance(tab.instance!.instanceId)}
                      className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
                        tab.instance.instanceId === activeInstanceId ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      <span className="truncate max-w-[60px]">{getInstanceLabel(tab.instance)}</span>
                    </button>
                  );
                }
                if (tab.type === 'ssh') {
                  return (
                    <button
                      key={tab.id}
                      onClick={() => userSelectTab(`${agentId}_ssh`)}
                      className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
                        isSSHActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Server className="w-3.5 h-3.5" />
                      SSH
                    </button>
                  );
                }
                return null;
              })}
              {!jobAccess.readOnly && renderAddMenu()}
            </div>
            <div ref={setPaneControlsSlot} className="flex items-center shrink-0 pl-1 empty:hidden" />
            {tabBarRight && (
              <div className="flex items-center gap-1 shrink-0 pl-2">
                {tabBarRight}
              </div>
            )}
          </div>
          {/* Content */}
          <div className="flex-1 min-h-0 relative overflow-hidden">
            {/* Bottom layer while the job waits to start — see the desktop stack. */}
            {jobQueued && (
              <div className="absolute inset-0">
                <JobQueuedPanel queuedAt={jobQueuedAt} statusSummary={jobQueuedSummary} onOpenQueueSettings={onOpenQueueSettings} />
              </div>
            )}
            {filesToolEnabled && (
              <div className={`absolute inset-0 ${isFilesActive ? '' : 'hidden'}`}>
                <WorkerFilesPanel key={agentId} agentId={agentId} serverId={agent?.serverId} rootPath={filesRootPath} />
              </div>
            )}
            {browserShown && jobId && jobBrowser && (
              <div className={`absolute inset-0 ${isBrowserActive ? '' : 'hidden'}`}>
                <RemoteBrowserPane jobId={jobId} view={jobBrowser} shown={isBrowserActive} />
              </div>
            )}
            {(sshActivity.active || sshConnection.connected) && (
              <div className={`absolute inset-0 ${isSSHActive ? '' : 'hidden'}`}>
                <SSHConsole key={`${agentId}_ssh`} agentId={agentId} isActive={isSSHActive} />
              </div>
            )}
            {terminalInstances.map((instance) => {
              const isActive = instance.instanceId === activeInstanceId && !isFilesActive && !isSSHActive && !isBrowserActive;
              return (
                <div key={instance.instanceId} className={`absolute inset-0 ${isActive ? '' : 'invisible'}`}>
                  <TerminalViewport
                    terminalId={instance.instanceId}
                    isActive={isActive}
                    startupCommand={channel?.agentConfig?.startingCommand || channel?.agentConfig?.previewStartCommand}
                    coderChat={coderChatPropsFor(instance)}
                    headerSlot={isActive && !isGraphVisible ? paneControlsSlot : null}
                  />
                </div>
              );
            })}
            {jobId && (
              // The graph overlays the tool pane; the toggle that dismisses it
              // lives in the tab bar above, which this z-20 layer never covers.
              <div className={`absolute inset-0 z-20 ${isGraphVisible ? '' : 'hidden'}`}>
                <WorkflowChannelView key={jobId} jobId={jobId} shown={isGraphVisible} onNodeActivate={handleGraphNodeActivate} />
              </div>
            )}
          </div>
          {coderSwitchModal}
        </div>
      );
    }

    // Desktop: the tool pane owns the full width — but for the job's page, which sits beside it (the chat drives the
    // browser, so the two are read together). The tools stay the first panel in every state, so a terminal is never
    // remounted by the page coming or going.
    return (
      <div className="h-full bg-slate-900 overflow-hidden flex flex-col">
        {renderToolsTabBar()}
        <PanelGroup direction="horizontal" autoSaveId="job-browser-beside" className="flex-1 min-h-0">
          <Panel id="job-tools" order={1} defaultSize={50} minSize={25} className="relative min-w-0">
            {renderToolsContent()}
          </Panel>
          {browserBesideOpen && jobId && jobBrowser && (
            <>
              <PanelResizeHandle className="w-1 cursor-col-resize bg-slate-700/70 transition-colors hover:bg-blue-300/60" />
              <Panel id="job-browser" order={2} defaultSize={50} minSize={25} className="min-w-0">
                <RemoteBrowserPane jobId={jobId} view={jobBrowser} onHide={() => setBrowserFolded(true)} />
              </Panel>
            </>
          )}
        </PanelGroup>
        {coderSwitchModal}
      </div>
    );
  }

  // =========================================================================
  // LAYOUT: Non-agent chat channel with preview
  // Tabbed: Browser + Terminal + Chat (inspired by agent/job channel layout)
  // =========================================================================
  if (previewPanel) {
    const isTerminalTabActive = activeInstanceId === `${agentId}_terminal`;

    // Default to preview tab if nothing selected
    if (!activeInstanceId) {
      // Defer to avoid setState-during-render
      setTimeout(() => setActiveInstanceId(`${agentId}_preview`), 0);
    }

    const tabBar = (
      <div className="flex items-center h-10 border-b border-slate-700/70 px-2 shrink-0 bg-slate-900">
        <div className="flex-1 flex items-stretch self-stretch min-w-0">
          <button
            onClick={() => userSelectTab(`${agentId}_preview`)}
            className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              isPreviewActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            Browser
          </button>
          <button
            onClick={() => userSelectTab(`${agentId}_terminal`)}
            className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              isTerminalTabActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            Terminal
          </button>
          <button
            onClick={() => userSelectTab(`${agentId}_chat`)}
            className={`flex items-center gap-1.5 self-stretch px-3 text-[13px] font-medium transition-colors border-b-2 shrink-0 ${
              isChatActive ? 'border-blue-300 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            Chat
          </button>
        </div>
      </div>
    );

    const contentArea = (
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {/* Browser tab */}
        <div className={`absolute inset-0 ${isPreviewActive ? '' : 'hidden'}`}>
          {previewPanel}
        </div>
        {/* Terminal tab — use invisible (not hidden) so xterm can measure dimensions */}
        {previewTerminalId && (
          <div className={`absolute inset-0 ${isTerminalTabActive ? '' : 'invisible'}`}>
            <TerminalViewport
              terminalId={previewTerminalId}
              isActive={isTerminalTabActive}
              startupCommand={channel?.agentConfig?.startingCommand || channel?.agentConfig?.previewStartCommand}
            />
          </div>
        )}
        {/* Chat tab */}
        <div className={`absolute inset-0 ${isChatActive ? '' : 'hidden'}`}>
          <ChatWithMembers agentId={agentId} hideMemberList={!isMobile}>
            {chatPanel}
          </ChatWithMembers>
        </div>
      </div>
    );

    if (isMobile) {
      return (
        <div className="h-full flex flex-col bg-slate-900 overflow-hidden">
          {tabBar}
          {contentArea}
        </div>
      );
    }

    // Desktop: tabbed layout with member sidebar
    return (
      <div className="h-full bg-slate-900 overflow-hidden flex">
        <div className="flex-1 min-w-0 flex flex-col">
          {tabBar}
          {contentArea}
        </div>
        <MemberSidebar channelId={agentId} />
        {coderSwitchModal}
      </div>
    );
  }

  // Chat-only channel: full-height chat, no tabs needed
  return (
    <div className="h-full bg-slate-900 overflow-hidden">
      <ChatWithMembers agentId={agentId}>
        {chatPanel}
      </ChatWithMembers>
      {coderSwitchModal}
    </div>
  );
};

/**
 * A job's panes. A job that uses another member's own browser is the team's to read but only
 * that member's to instruct: its panes are read-only for everyone else (remoteBrowser/jobAccess.ts) — they still stop
 * it or end its session from the job's header, as anyone with those rights may.
 */
/**
 * Each job's page beside its chat, folded or not, and whether the job had a page then — kept while the app runs, so a
 * job opened again is as the person left it (ModalityServer mounts again on every job switch).
 */
const BROWSER_FOLDS = new Map<string, { folded: boolean; live: boolean }>();

export const ModalityServer: React.FC<ModalityServerProps> = (props) => {
  const job = useJobStore((s) => (props.jobId ? s.jobs.get(props.jobId) : undefined));
  const member = useBrowserJobMember(job);
  const mayInteract = useMayInteractWithJob(job);
  const access = useMemo<JobAccess>(() => {
    if (!member.mayInstruct) return { readOnly: true, reason: 'browser', memberName: member.memberName };
    if (!mayInteract) return { readOnly: true, reason: 'reader', memberName: null };
    return { readOnly: false, reason: null, memberName: null };
  }, [member.mayInstruct, member.memberName, mayInteract]);
  return (
    <JobAccessContext.Provider value={access}>
      <ModalityServerPanes {...props} />
    </JobAccessContext.Provider>
  );
};

export default ModalityServer;
