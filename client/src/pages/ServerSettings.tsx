import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Navigate, useParams, useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { Trans, useTranslation } from 'react-i18next';
import { BanModal } from '../components/BanModal';
import { MachineOpBusyHint } from './serverSettings/MachineOpBusyHint';
import { busyOpLabelKey } from './sessionRefusal';
import { DeleteServerModal } from '../components/DeleteServerModal';
import { useAppStore, workspaceConnection } from '@runhq/ui';
import { useServerStore, CloudServerDeleteError } from '@runhq/ui';
import { useConnectionStore, useIsAdmin, hasCloudRecord, type TierChangeDisk } from '@runhq/ui';
import { TIERS, SELECTABLE_TIERS, formatDiskMonthly, formatPrice, type TierDef } from '../config/tiers';
import {
  Settings,
  Users,
  Trash2,
  Check,
  Clock,
  X,
  Layers,
  Terminal,
  Server,
  MessageCircle,
  Lock,
  Sliders,
  Brain,
  FolderOpen,
  FolderKanban,
  FileText,
  BookOpen,
  RotateCcw,
  LucideIcon,
  ExternalLink,
  MapPin,
  AlertTriangle,
  Loader2,
  ArrowUpCircle,
  Cpu,
  HardDrive,
  ChevronDown,
  ArrowLeft,
  ClipboardList,
  KeyRound,
  Eye,
  EyeOff,
  ShieldCheck,
  Bot,
  Sparkles,
} from 'lucide-react';
import type {
  ToolCategory,
  AuditEngineKind,
  AuditClaudeModel,
  AuditClaudeThinkingEffort,
  AuditCodexModel,
  AuditCodexThinkingEffort,
  ResolvedAuditDefaults,
} from '@runhq/server-protocol';
import { AUDIT_ENGINE_KINDS } from '@runhq/server-protocol';
import { RoleManagement } from '../components/RoleManagement';
import { MembersTable } from '../components/MembersTable';
import { Avatar } from '../components/Avatar';
import { ServerSecuritySection } from '../components/ServerSecuritySection';
import { MigrateHostModal } from '../components/server/MigrateHostModal';
import { CapacityBlockedPanel } from '../components/server/CapacityBlockedPanel';
import { readHostMigrationState } from '../components/server/hostMigrationState';
import { AdminMigrationsPanel } from '../components/settings/AdminMigrationsPanel';
import { ServerSecretsSection } from './serverSettings/ServerSecretsSection';
import { InferenceSection } from './serverSettings/InferenceSection';
import { AiModelsSection } from './serverSettings/AiModelsSection';
import { GithubCredentialsSection } from './serverSettings/GithubCredentialsSection';
import { TeamBrowserSection } from './serverSettings/TeamBrowserSection';
import { ServerProjectsSection } from './serverSettings/ServerProjectsSection';
import { ServerAgentsSection } from './serverSettings/ServerAgentsSection';
import { StorageDiskCard } from './serverSettings/StorageDiskCard';
import { ServerStorageSection } from './serverSettings/ServerStorageSection';
import { TransferOwnershipSection } from './serverSettings/TransferOwnershipSection';
import {
  AUDIT_CLAUDE_MODEL_OPTIONS,
  auditClaudeModelMenu,
  AUDIT_CODEX_MODEL_OPTIONS,
  AUDIT_CLAUDE_EFFORT_OPTIONS,
  AUDIT_CODEX_EFFORT_OPTIONS,
  AUDIT_ENGINE_LABEL_KEYS,
  auditEngineDefaultLabel,
  auditModelDefaultLabel,
  auditEffortDefaultLabel,
} from './serverSettings/auditDefaults';
import { Copy, Database, RefreshCw, Shield, Upload, UserPlus, WifiOff } from 'lucide-react';
import { SettingsSection } from '../components/settings/SettingsSection';
import { FormActions, FormRow, INPUT, inputClass, LinkButton, Said, Select, UNIT_INPUT } from '../components/settings/settingsForm';
import {
  ConfirmBar,
  EditorButton,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
  StatusChip,
  SubTabs,
  Switch,
} from '../components/users/crmControls';
import { BLEED, InfoRow, Notice, SettingsPage, SettingsRail, SettingsShell, type RailGroup } from './settingsShell';
import { useAuthStore, authedFetch } from '@runhq/ui';
import { API_URL } from '@/lib/env';
import { buildServerHomePath, isServerSettingsAnchorId, isServerSettingsSection, SERVER_SETTINGS_ANCHORS, type ServerSettingsSection } from './serverPath';
import { useServerSettingsStore } from '@runhq/ui';
import { selectServerVersionLabel, useServerStatusStore } from '@runhq/ui';
import { isByodServer } from '@runhq/ui/lib/serverKinds';
import { ServerUsageSection } from './serverSettings/ServerUsageSection';
import { machineRate, useMachineRates } from '../hooks/useMachineRates';
import { purchasesInApp, upgradeOffer, withoutPurchaseWording } from '@runhq/ui/platform/purchases';
import { useServerEntitlements } from '@runhq/ui';
import { IS_COMMUNITY, type EditionCapability } from '@runhq/ui/edition/edition';
import { PlanUpgradeRow } from '../components/billing/PlanUpgradeRow';
import { ByodComputerSection } from '../components/byod/ByodComputerSection';
import { ComputerDeleteNotice } from '../components/computers/ComputerDeleteNotice';
import { ByodDeleteNotice } from '../components/byod/ByodDeleteNotice';

// The section list itself lives in `serverPath` alongside the path builder that
// deep-links into a section, so a caller elsewhere in the app can't link to a
// section this page doesn't have.
type SettingsSection = ServerSettingsSection;

const SECTION_DEFS: {
  id: SettingsSection;
  labelKey: string;
  /** The page's one line under its title. */
  purposeKey: string;
  group: ServerSettingsGroup;
  remoteOnly?: boolean;
  adminOnly?: boolean;
  /** Shown only when the workspace's server reports this feature in GET /info. */
  feature?: 'teamBrowser';
  /**
   * RunHQ cloud's: absent from the Community build, whose page for it is a
   * stub (client/build-config/edition.ts). Community's people are its local
   * accounts (Settings › Users).
   */
  cloudOnly?: boolean;
  /** The Community edition's own (build-time, like `cloudOnly`): the cloud's page for it lives elsewhere. */
  communityOnly?: boolean;
  /** Shown only when the server's edition backs it (GET /info `capabilities`). */
  capability?: EditionCapability;
}[] = [
  { id: 'general', labelKey: 'sectionGeneral', purposeKey: 'purposeGeneral', group: 'workspace' },
  { id: 'projects', labelKey: 'sectionProjects', purposeKey: 'purposeProjects', group: 'workspace' },
  { id: 'team', labelKey: 'sectionMembers', purposeKey: 'purposeTeam', group: 'workspace', cloudOnly: true },
  { id: 'roles', labelKey: 'sectionRoles', purposeKey: 'purposeRoles', group: 'workspace' },
  { id: 'security', labelKey: 'sectionSecurity', purposeKey: 'purposeSecurity', group: 'workspace', cloudOnly: true },
  // The credential this server talks to GitHub with (the cloud's is the RunHQ GitHub App, per project).
  { id: 'github', labelKey: 'sectionGithub', purposeKey: 'purposeGithub', group: 'workspace', adminOnly: true, communityOnly: true },
  { id: 'agent-defaults', labelKey: 'sectionAgentDefaults', purposeKey: 'purposeAgentDefaults', group: 'agents' },
  { id: 'jobs', labelKey: 'sectionJobs', purposeKey: 'purposeJobs', group: 'agents' },
  { id: 'agents', labelKey: 'sectionAgents', purposeKey: 'purposeAgents', group: 'agents' },
  { id: 'inference', labelKey: 'sectionInference', purposeKey: 'purposeInference', group: 'agents', cloudOnly: true },
  // The owner's own model providers and which answers each of the server's AI roles.
  { id: 'ai-models', labelKey: 'sectionAiModels', purposeKey: 'purposeAiModels', group: 'agents', adminOnly: true, capability: 'byoModel' },
  // The team browser: the workspace's own Chrome, signed in to the team's accounts.
  // Withdrawn for now: a server only reports it with RUNHQ_TEAM_BROWSER_ENABLED=true.
  { id: 'browser', labelKey: 'sectionBrowser', purposeKey: 'purposeBrowser', group: 'agents', feature: 'teamBrowser', cloudOnly: true },
  { id: 'tools', labelKey: 'sectionTools', purposeKey: 'purposeTools', group: 'agents' },
  { id: 'prompts', labelKey: 'sectionPrompts', purposeKey: 'purposePrompts', group: 'agents' },
  { id: 'secrets', labelKey: 'sectionSecrets', purposeKey: 'purposeSecrets', group: 'agents' },
  { id: 'machine', labelKey: 'sectionMachine', purposeKey: 'purposeMachine', group: 'machine', remoteOnly: true },
  // What the server costs and what for. Billed to the owner; readable by those
  // who choose its machine and agents (the BE gates it the same way).
  { id: 'usage', labelKey: 'sectionUsage', purposeKey: 'purposeUsage', group: 'machine', adminOnly: true, cloudOnly: true },
  // The disk is the machine's, not any project's — and it fills up on the
  // local dev box too, so unlike Machine this is not remote-only.
  { id: 'storage', labelKey: 'sectionStorage', purposeKey: 'purposeStorage', group: 'machine', adminOnly: true },
  { id: 'ports', labelKey: 'sectionPublicPorts', purposeKey: 'purposePorts', group: 'machine', remoteOnly: true },
  { id: 'logs', labelKey: 'sectionLogs', purposeKey: 'purposeLogs', group: 'machine' },
  { id: 'migrations', labelKey: 'sectionMigrations', purposeKey: 'purposeMigrations', group: 'machine', adminOnly: true },
];

type ServerSettingsGroup = 'workspace' | 'agents' | 'machine';

/** The rail's groups, in order; each label is a `serverConfig` key. */
const SERVER_SETTINGS_GROUPS: readonly { id: ServerSettingsGroup; labelKey: string }[] = [
  { id: 'workspace', labelKey: 'groupWorkspace' },
  { id: 'agents', labelKey: 'groupAgents' },
  { id: 'machine', labelKey: 'groupMachine' },
];

/**
 * An on/off whose save is in flight (aria-busy), in the settings switch look.
 * A `<label>` holds the text and the switch, so the whole row names it.
 */
const BusySwitchRow: React.FC<{ label: string; hint?: string; on: boolean; busy: boolean; onToggle: () => void }> = ({ label, hint, on, busy, onToggle }) => (
  <label className="flex cursor-pointer items-start justify-between gap-4">
    <span className="min-w-0">
      <span className="block text-sm text-slate-200">{label}</span>
      {hint && <span className="mt-0.5 block text-xs text-slate-400">{hint}</span>}
    </span>
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-busy={busy}
      disabled={busy}
      onClick={onToggle}
      className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors ${on ? 'bg-blue-300' : 'bg-slate-700'} ${busy ? 'cursor-wait opacity-60' : ''}`}
    >
      <span className={`block h-4 w-4 rounded-full transition-transform ${on ? 'translate-x-[18px] bg-slate-900' : 'translate-x-[2px] bg-slate-400'}`} />
    </button>
  </label>
);

/** A 50–95 % threshold, typed and committed on blur, with its unit inside the field. */
const PercentInput: React.FC<{ id: string; value: number; disabled: boolean; onChange: (n: number) => void; onCommit: (n: number) => void }> = ({ id, value, disabled, onChange, onCommit }) => (
  <span className="relative inline-flex w-28">
    <input
      id={id}
      type="number"
      min={50}
      max={95}
      step={5}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
      onBlur={(e) => onCommit(Number(e.target.value))}
      className={`${UNIT_INPUT} pr-9`}
    />
    <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-400">%</span>
  </span>
);

/** Copies a value; says so for a moment. */
const CopyButton: React.FC<{ value: string; label: string }> = ({ value, label }) => {
  const [copied, setCopied] = useState(false);
  return (
    <LinkButton
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {label}
    </LinkButton>
  );
};

interface PublicPortMapping {
  id: string;
  serverId: string;
  subdomain: string;
  port: number;
  label?: string;
  createdAt: string;
  updatedAt: string;
}

// Tool categories with their tools (mirrored from server)
const TOOL_CATEGORIES: Record<ToolCategory, readonly string[]> = {
  terminal: ['terminal_run'],
  ssh: ['ssh_connect', 'ssh_run', 'ssh_disconnect'],
  user: ['ask_user', 'ask_choice', 'task_complete'],
  monitoring: [],
  configuration: ['update_config'],
  memory: ['remember', 'forget'],
  tasks: ['task_get', 'task_status', 'task_comment', 'task_list'],
  files: ['write_file', 'read_file', 'list_files', 'delete_file', 'find_files', 'search_files'],
  project: [],
  operator: [],
  skills: ['skill_list', 'skill_read', 'skill_write', 'skill_search'],
} as const;

// Tool category configuration with icons and translation keys
const TOOL_CATEGORY_CONFIG_DEFS: Record<ToolCategory, {
  labelKey: string;
  descriptionKey: string;
  Icon: LucideIcon;
  bgClass: string;
  iconClass: string;
}> = {
  terminal: {
    labelKey: 'toolTerminal',
    descriptionKey: 'toolTerminalDesc',
    Icon: Terminal,
    bgClass: 'bg-amber-500/20',
    iconClass: 'text-amber-400',
  },
  ssh: {
    labelKey: 'toolSSH',
    descriptionKey: 'toolSSHDesc',
    Icon: Server,
    bgClass: 'bg-purple-500/20',
    iconClass: 'text-purple-400',
  },
  user: {
    labelKey: 'toolUserInteraction',
    descriptionKey: 'toolUserInteractionDesc',
    Icon: MessageCircle,
    bgClass: 'bg-cyan-500/20',
    iconClass: 'text-cyan-400',
  },
  monitoring: {
    labelKey: 'toolMonitoring',
    descriptionKey: 'toolMonitoringDesc',
    Icon: Clock,
    bgClass: 'bg-orange-500/20',
    iconClass: 'text-orange-400',
  },
  configuration: {
    labelKey: 'toolConfiguration',
    descriptionKey: 'toolConfigurationDesc',
    Icon: Sliders,
    bgClass: 'bg-slate-500/20',
    iconClass: 'text-slate-400',
  },
  memory: {
    labelKey: 'toolMemory',
    descriptionKey: 'toolMemoryDesc',
    Icon: Brain,
    bgClass: 'bg-pink-500/20',
    iconClass: 'text-pink-400',
  },
  tasks: {
    labelKey: 'toolTasks',
    descriptionKey: 'toolTasksDesc',
    Icon: ClipboardList,
    bgClass: 'bg-yellow-500/20',
    iconClass: 'text-yellow-400',
  },
  files: {
    labelKey: 'toolFiles',
    descriptionKey: 'toolFilesDesc',
    Icon: FolderOpen,
    bgClass: 'bg-emerald-500/20',
    iconClass: 'text-emerald-400',
  },
  project: {
    labelKey: 'toolProjectFiles',
    descriptionKey: 'toolProjectFilesDesc',
    Icon: FileText,
    bgClass: 'bg-teal-500/20',
    iconClass: 'text-teal-400',
  },
  operator: {
    labelKey: 'toolOperator',
    descriptionKey: 'toolOperatorDesc',
    Icon: Users,
    bgClass: 'bg-violet-500/20',
    iconClass: 'text-violet-400',
  },
  skills: {
    labelKey: 'toolSkills',
    descriptionKey: 'toolSkillsDesc',
    Icon: BookOpen,
    bgClass: 'bg-indigo-500/20',
    iconClass: 'text-indigo-400',
  },
};

const REGION_DEFS = [
  // Fly regions
  { code: 'iad', labelKey: 'regionUsEast', descriptionKey: 'regionAshburn', provider: 'fly' },
  { code: 'lax', labelKey: 'regionUsWest', descriptionKey: 'regionLosAngeles', provider: 'fly' },
  { code: 'ams', labelKey: 'regionEurope', descriptionKey: 'regionAmsterdam', provider: 'fly' },
  { code: 'nrt', labelKey: 'regionAsia', descriptionKey: 'regionTokyo', provider: 'fly' },
  // Hetzner regions (temporarily disabled)
  { code: 'ash', labelKey: 'regionUsEast', descriptionKey: 'regionAshburn', provider: 'hetzner' },
  { code: 'hil', labelKey: 'regionUsWest', descriptionKey: 'regionHillsboro', provider: 'hetzner' },
  { code: 'fsn1', labelKey: 'regionEurope', descriptionKey: 'regionFalkenstein', provider: 'hetzner' },
  { code: 'nbg1', labelKey: 'regionEurope', descriptionKey: 'regionNuremberg', provider: 'hetzner' },
  { code: 'hel1', labelKey: 'regionEurope', descriptionKey: 'regionHelsinki', provider: 'hetzner' },
  { code: 'sin', labelKey: 'regionAsia', descriptionKey: 'regionSingapore', provider: 'hetzner' },
] as const;


// Legacy tier lookup for displaying current tier of old servers (translation keys)
const LEGACY_TIER_LABEL_KEYS: Record<string, string> = {
  'shared-cpu-1x': 'tierMicro',
  'shared-cpu-2x': 'tierSmall',
  'performance-cpu-2x': 'tierMedium',
  'performance-cpu-4x': 'tierLarge',
  'micro': 'tierMicroLegacy',
  'small': 'tierSmallLegacy',
  'medium': 'tierMediumLegacy',
  'large': 'tierLargeLegacy',
  'xlarge': 'XLarge',
  'xxlarge': 'XXLarge',
};

function getTierSpec(tierKey: string, provider: string): TierDef | undefined {
  return TIERS.find(t => t.tierKey === tierKey && t.provider === provider);
}

function getTierLabel(tierKey: string, provider: string, t?: (key: string) => string): string {
  const spec = getTierSpec(tierKey, provider);
  if (spec) return `${spec.cpuKind} ${spec.cpus} vCPU / ${spec.ram}`;
  const labelKey = LEGACY_TIER_LABEL_KEYS[tierKey];
  if (labelKey && t) return t(labelKey);
  if (labelKey) return labelKey;
  return tierKey;
}

function getRegionLabel(flyCode: string | null | undefined, t?: (key: string) => string): string {
  const region = REGION_DEFS.find((r) => r.code === flyCode);
  if (region && t) return `${t(region.labelKey)} (${t(region.descriptionKey)})`;
  return flyCode || (t ? t('unknown') : 'Unknown');
}

interface ServerMember {
  user: {
    id: string;
    email: string | null;
    name: string | null;
    avatarUrl: string | null;
    mfaEnabled: boolean;
  };
  role: 'owner' | 'member';
}

interface ServerInfo {
  id: string;
  name: string;
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * The serverConfig key that explains a failed delete. Read from the STRUCTURED
 * refusal, never the `error` prose (English, or transport text like `HTTP 504`):
 * - `server_busy` + `busyOp` — another op holds the lock; name it (as Restart /
 *   Rebuild do). "Try again" cannot help while, say, the owner's own earlier
 *   delete is still finishing.
 * - `server_busy` + no `busyOp` — the wire's quarantine form: the workspace is
 *   paused for support, and nothing resolves on its own.
 * - anything else — the generic "try again".
 */
function deleteRefusalKey(err: unknown): string {
  if (!(err instanceof CloudServerDeleteError) || err.code !== 'server_busy') return 'failedToDeleteServer';
  return busyOpLabelKey(err) ?? 'serverQuarantinedHint';
}

export const ServerSettings: React.FC = () => {
  const { t } = useTranslation('serverConfig');
  const { t: tComputers } = useTranslation('computers');
  const navigate = useNavigate();
  const location = useLocation();
  const { serverId: urlServerId } = useParams<{ serverId: string }>();
  const currentServerId = useServerStore((state) => state.currentServerId);
  const cloudServers = useServerStore((state) => state.cloudServers);
  const renameServer = useServerStore((state) => state.renameCloudServer);
  const deleteServer = useServerStore((state) => state.deleteCloudServer);

  // Also get server info from connection store as fallback
  const { serverId: connectedServerId, serverName: connectedServerName, isLocalDev, isSingleServer, connected, connecting, reconnecting } = useConnectionStore();
  // Region, machine, usage and public ports are the cloud's record of the server; a local-dev or Community server has none.
  const cloudRecord = hasCloudRecord({ isLocalDev, isSingleServer });

  // URL param is the source of truth, then connection store, then server store
  const effectiveServerId = urlServerId || connectedServerId || currentServerId;
  const serverFromStore = effectiveServerId ? cloudServers.get(effectiveServerId) : null;

  // Use store server or create a minimal server object from connection data
  const currentServer = serverFromStore || (effectiveServerId && connectedServerName ? {
    id: effectiveServerId,
    name: connectedServerName,
  } : null);

  // The plan governing this workspace (its owner's): public ports are not on every plan (RunHQ Free).
  const serverPlan = useServerEntitlements(effectiveServerId);
  const portsOffer = upgradeOffer(serverPlan, 'publicPorts');
  const { t: tPlan } = useTranslation('plan');

  const serverSettingsTab = useAppStore((state) => state.serverSettingsTab);
  const setServerSettingsTab = useAppStore((state) => state.setServerSettingsTab);

  // Server settings is a URL-driven page (/server/:id/settings). Closing it
  // means leaving that URL: prefer history back (restores whatever view the
  // user opened settings from); when this page IS the first history entry
  // (direct deep-link), fall back to the server-home landing.
  const closeSettings = useCallback(() => {
    if (location.key !== 'default') {
      navigate(-1);
    } else if (effectiveServerId) {
      navigate(buildServerHomePath(effectiveServerId), { replace: true });
    }
  }, [location.key, effectiveServerId, navigate]);

  const serverVersion = useServerStatusStore((s) => s.serverVersion);
  const serverVersionLabel = useServerStatusStore(selectServerVersionLabel);
  const serverFeatures = useServerStatusStore((s) => s.features);
  const serverEdition = useServerStatusStore((s) => s.edition);
  const isUpdatingServer = useServerStatusStore((s) => s.isUpdatingServer);
  const setIsUpdatingServer = useServerStatusStore((s) => s.setIsUpdatingServer);
  const setServerVersion = useServerStatusStore((s) => s.setServerVersion);
  const applyServerInfo = useServerStatusStore((s) => s.applyServerInfo);
  const liveSystemUsage = useServerStatusStore((s) => s.systemUsage);
  const latestServerVersion = useAppStore((s) => s.latestServerVersion);
  const serverHasUpdate = !!(serverVersion && latestServerVersion && serverVersion !== latestServerVersion);
  const [searchParams, setSearchParams] = useSearchParams();

  // Determine the initial section: in-memory store tab wins (for programmatic
  // navigation from elsewhere in the app), then URL query param, then default.
  // `claude-accounts` is what this section was called: links to it still land here.
  const rawUrlSection = searchParams.get('section') === 'claude-accounts' ? 'inference' : searchParams.get('section');
  const urlSection: SettingsSection | null = isServerSettingsSection(rawUrlSection) ? rawUrlSection : null;
  const [activeSection, setActiveSectionState] = useState<SettingsSection>(
    (serverSettingsTab as SettingsSection) || urlSection || 'general'
  );

  // Wrapper that keeps the URL query param in sync with the active section so
  // the page is deep-linkable and survives a refresh. Uses `replace` to avoid
  // polluting history with intra-settings navigation.
  const setActiveSection = useCallback((section: SettingsSection) => {
    setActiveSectionState(section);
    setSearchParams((prev) => {
      const newParams = new URLSearchParams(prev);
      if (section === 'general') {
        newParams.delete('section');
      } else {
        newParams.set('section', section);
      }
      return newParams;
    }, { replace: true });
  }, [setSearchParams]);

  // Clear the store tab after consuming it
  useEffect(() => {
    if (serverSettingsTab) {
      setActiveSection(serverSettingsTab as SettingsSection);
      setServerSettingsTab(null);
    }
  }, [serverSettingsTab, setServerSettingsTab, setActiveSection]);

  // A link INTO a section while the page is already open changes only the
  // URL — the top bar stays up over this page, and its project menu's gear
  // links straight to Projects — so follow the URL after mount too: it is
  // this page's source of truth, and a link that works from everywhere else
  // must not fall silent here. The page's own section clicks write the URL
  // they set (`setActiveSection`), so for them this is a no-op; no param is
  // General, as on mount. A store tab still pending its consumption above
  // wins, as it does on mount — the effect stands down until it is cleared.
  useEffect(() => {
    if (serverSettingsTab) return;
    const wanted: SettingsSection = urlSection ?? 'general';
    setActiveSectionState((current) => (current === wanted ? current : wanted));
  }, [urlSection, serverSettingsTab]);
  const [members, setMembers] = useState<ServerMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);

  // Preview token expiry (moved to per-channel settings)

  // Server icon (emoji stored in localStorage, image stored in API)
  const [serverIcon, setServerIcon] = useState<string>('');
  const [showIconPicker, setShowIconPicker] = useState(false);
  const iconFileInputRef = React.useRef<HTMLInputElement>(null);

  // Load server icon from server data (API source of truth)
  useEffect(() => {
    if (effectiveServerId && currentServer?.iconUrl) {
      setServerIcon(currentServer.iconUrl);
    } else {
      setServerIcon('');
    }
  }, [effectiveServerId, currentServer?.iconUrl]);

  const handleSetIcon = (emoji: string) => {
    if (!effectiveServerId) return;
    setServerIcon(emoji);
    setShowIconPicker(false);
    // Save to API
    const token = useAuthStore.getState().token;
    if (token) {
      authedFetch(`${API_URL}/api/servers/${effectiveServerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ iconUrl: emoji }),
      }).then(() => {
        // Refresh server list to update Layout sidebar
        useServerStore.getState().fetchCloudServers();
      }).catch(err => console.error('Failed to save emoji icon to API:', err));
    }
    window.dispatchEvent(new Event('server-icon-changed'));
  };

  const handleClearIcon = () => {
    if (!effectiveServerId) return;
    setServerIcon('');
    setShowIconPicker(false);
    // Clear from API
    const token = useAuthStore.getState().token;
    if (token) {
      authedFetch(`${API_URL}/api/servers/${effectiveServerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ iconUrl: null }),
      }).then(() => {
        useServerStore.getState().fetchCloudServers();
      }).catch(err => console.error('Failed to clear icon from API:', err));
    }
    window.dispatchEvent(new Event('server-icon-changed'));
  };

  const handleIconImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !effectiveServerId) return;
    // Reset input so the same file can be re-selected
    e.target.value = '';

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        // Resize to 96x96, center-crop to square
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 96;
        const ctx = canvas.getContext('2d')!;
        const size = Math.min(img.width, img.height);
        const sx = (img.width - size) / 2;
        const sy = (img.height - size) / 2;
        ctx.drawImage(img, sx, sy, size, size, 0, 0, 96, 96);
        const dataUrl = canvas.toDataURL('image/png');

        // Update local state immediately
        setServerIcon(dataUrl);
        setShowIconPicker(false);
        window.dispatchEvent(new Event('server-icon-changed'));

        // Save to API (source of truth)
        const token = useAuthStore.getState().token;
        if (token) {
          authedFetch(`${API_URL}/api/servers/${effectiveServerId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ iconUrl: dataUrl }),
          }).then(() => {
            useServerStore.getState().fetchCloudServers();
          }).catch(err => console.error('Failed to save icon to API:', err));
        }
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  };

  // Server name editing
  const [serverName, setServerName] = useState(currentServer?.name || '');
  const [savingName, setSavingName] = useState(false);

  // Tools state
  const [enabledCategories, setEnabledCategories] = useState<Record<ToolCategory, boolean> | null>(null);
  const [savingTools, setSavingTools] = useState(false);
  const [toolsLoading, setToolsLoading] = useState(false);
  // Whether the values in the settings state are the SERVER'S. Until a load has
  // succeeded they are only the page's initial defaults, and the sections made
  // of nothing but these settings (Tools, Agent defaults, Jobs) must not present
  // them as the configuration — an owner with queuing on at 60% would read it
  // as off at 70%, and a toggle would save a value derived from that lie.
  const [serverSettingsLoaded, setServerSettingsLoaded] = useState(false);
  const [serverSettingsLoadError, setServerSettingsLoadError] = useState<string | null>(null);
  // Sticky once loaded: a socket blip keeps the form up (its values were real)
  // while the reconnect refreshes them. Before that: the server's settings are
  // unknowable until the socket is up (the bridge answers "Not connected"), so
  // the section says which it is waiting on — the connection, or the request.
  const serverSettingsGate: 'loaded' | 'loading' | 'disconnected' | 'failed' =
    serverSettingsLoaded ? 'loaded'
    : toolsLoading || (!connected && (connecting || reconnecting)) ? 'loading'
    : !connected ? 'disconnected'
    : serverSettingsLoadError ? 'failed'
    : 'loading';

  // A deep link may name a block inside the section (`#job-queue`, from the
  // queued-job panel — see SERVER_SETTINGS_ANCHORS). The block is not in the
  // DOM when the page first renders: the section body waits on the settings
  // request, and on a cold load the whole page sits behind the "no server"
  // guard until the server list arrives. So the scroll is attached to the
  // block's own mount (a callback ref on the anchored element) rather than to
  // whichever loading flags happen to precede it today. Only declared anchors
  // scroll — the hash is untrusted input.
  const anchorId = location.hash.slice(1);
  const scrollAnchoredBlockIntoView = useCallback((el: HTMLElement | null) => {
    if (el && isServerSettingsAnchorId(anchorId) && el.id === anchorId) {
      el.scrollIntoView({ block: 'start' });
    }
  }, [anchorId]);

  const [selectedCategory, setSelectedCategory] = useState<ToolCategory | null>(null);

  // Agent defaults state
  // Server-wide default for the task "Run on an isolated branch" checkbox.
  // Servers that predate the setting have no stored value → default ON.
  const [defaultTaskUseWorktree, setDefaultTaskUseWorktree] = useState<boolean>(true);
  // Isolate jobs: one OS user per job. Off by default.
  const [isolateJobs, setIsolateJobs] = useState<boolean>(false);
  // The agent every job runs on. null = each job/task start picks its agent.
  // PR audit engine override. null = inherit the server default (RUNHQ_AUDIT_ENGINE).
  const [auditEngine, setAuditEngine] = useState<AuditEngineKind | null>(null);
  const [auditClaudeModel, setAuditClaudeModel] = useState<AuditClaudeModel | null>(null);
  const [auditClaudeThinkingEffort, setAuditClaudeThinkingEffort] = useState<AuditClaudeThinkingEffort | null>(null);
  const [auditCodexModel, setAuditCodexModel] = useState<AuditCodexModel | null>(null);
  const [auditCodexThinkingEffort, setAuditCodexThinkingEffort] = useState<AuditCodexThinkingEffort | null>(null);
  // What each `null` audit override above actually falls back to on this server
  // (RUNHQ_AUDIT_ENGINE / RUNHQ_AUDIT_CLI_MODEL / the CLI's own pins), so the
  // "Server default" options can name the engine and model they inherit. Null
  // until loaded, and on a server too old to report it — the labels then read
  // exactly as they did before.
  const [auditDefaults, setAuditDefaults] = useState<ResolvedAuditDefaults | null>(null);
  const [cpuQueueEnabled, setCpuQueueEnabled] = useState<boolean>(false);
  const [cpuQueueThreshold, setCpuQueueThreshold] = useState<number>(70);
  const [memoryQueueEnabled, setMemoryQueueEnabled] = useState<boolean>(false);
  const [memoryQueueThreshold, setMemoryQueueThreshold] = useState<number>(80);
  const [savingAgentDefaults, setSavingAgentDefaults] = useState(false);

  // Region state
  const [currentRegion, setCurrentRegion] = useState<string | null>(null);
  const [currentTier, setCurrentTier] = useState<string | null>(null);
  const [currentProvider, setCurrentProvider] = useState<string>('hetzner');
  const [serverIp, setServerIp] = useState<string | null>(null);
  const [machineId, setMachineId] = useState<string | null>(null);
  const [rootPassword, setRootPassword] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [resettingPassword, setResettingPassword] = useState(false);
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const machineRates = useMachineRates();
  const [machineUsage, setMachineUsage] = useState<{ machineStartedAt: string | null; uptimeMinutes: number | null; hourlyRateCents: number; tier: string } | null>(null);
  const [autoSuspendEnabled, setAutoSuspendEnabled] = useState<boolean>(false);
  const [autoSuspendIdleMinutes, setAutoSuspendIdleMinutes] = useState<number>(15);
  const [savingAutoSuspend, setSavingAutoSuspend] = useState(false);
  const [autoSuspendError, setAutoSuspendError] = useState<string | null>(null);
  const [restartingMachine, setRestartingMachine] = useState(false);
  const [restartMachineError, setRestartMachineError] = useState<string | null>(null);
  const [restartMachineSuccess, setRestartMachineSuccess] = useState<string | null>(null);
  const [rebuildingMachine, setRebuildingMachine] = useState(false);
  const [rebuildMachineError, setRebuildMachineError] = useState<string | null>(null);
  const [showRebuildConfirm, setShowRebuildConfirm] = useState(false);
  // The i18n key naming the operation currently holding the server's op lock
  // ('serverBusy_host_migration'), derived from the STRUCTURED `busyOp` field the
  // `409 { code: 'server_busy' }` body carries — never parsed out of the `error`
  // prose. Null when nothing holds the lock, and null for a QUARANTINED server:
  // that names no holder (there is no operation to report), and its scrubbed
  // "contact support" sentence is surfaced in the error banner instead.
  const [busyOpKey, setBusyOpKey] = useState<string | null>(null);
  const [showMigrateHost, setShowMigrateHost] = useState(false);
  const [capacityBlocked, setCapacityBlocked] = useState(false);
  const [capacityBlockReason, setCapacityBlockReason] = useState<string | null>(null);
  // Whether a host migration is running right now, and the last one that failed.
  // Both come off the server row: a migration outlives the request that started
  // it, and a failed one restores the row to its pre-migration state — so
  // without these this panel offers a pristine "Migrate to another host" button
  // both while a migration is under way and seconds after one has died.
  const [hostMigrationInProgress, setHostMigrationInProgress] = useState(false);
  const [migrationFailure, setMigrationFailure] = useState<{ at: string; error: string | null } | null>(null);
  // The server's cloud status. 'provisioning' means a STRUCTURAL operation is
  // running (host migration, region change, rebuild). Restarting/rebuilding
  // mid-migration relaunches the very machine whose disk is being block-copied,
  // which yields a torn copy — the BE refuses it, but the button should not
  // even offer it.
  const [serverStatus, setServerStatus] = useState<string | null>(null);
  const [updateServerError, setUpdateServerError] = useState<string | null>(null);
  const [updateServerSuccess, setUpdateServerSuccess] = useState<string | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<string>('');
  const [regionLoading, setRegionLoading] = useState(false);
  const [changingRegion, setChangingRegion] = useState(false);
  const [showRegionConfirm, setShowRegionConfirm] = useState(false);
  const [regionError, setRegionError] = useState<string | null>(null);

  // Tier change state
  const [selectedTier, setSelectedTier] = useState<string>('');
  const [changingTier, setChangingTier] = useState(false);
  const [showTierConfirm, setShowTierConfirm] = useState(false);
  const [tierError, setTierError] = useState<string | null>(null);
  const [tierValidating, setTierValidating] = useState(false);
  const [tierValidationError, setTierValidationError] = useState<string | null>(null);
  // What the pending tier change does to the disk, as the API states it (the
  // volume can grow but never shrink, so a tier with a smaller included disk
  // keeps the current one). Set by the validate call that opens the modal.
  const [tierDiskPlan, setTierDiskPlan] = useState<TierChangeDisk | null>(null);

  // Disk extension state
  const [currentDiskGb, setCurrentDiskGb] = useState<number | null>(null);

  // Team state
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<{ id: string; email: string; name: string; picture?: string } | null>(null);
  const setShowInviteModal = useAppStore((state) => state.setShowInviteModal);

  // Public Ports state
  const [portMappings, setPortMappings] = useState<PublicPortMapping[]>([]);
  // Where Public Ports are served (`<subdomain>.<domain>`), as the API reports
  // it from the Cloudflare zone; null until known.
  const [portsDomain, setPortsDomain] = useState<string | null>(null);
  const [portsLoading, setPortsLoading] = useState(false);
  const [newSubdomain, setNewSubdomain] = useState('');
  const [newPort, setNewPort] = useState('');
  const [newPortLabel, setNewPortLabel] = useState('');
  const [creatingPort, setCreatingPort] = useState(false);
  const [portError, setPortError] = useState<string | null>(null);
  const [subdomainStatus, setSubdomainStatus] = useState<'idle' | 'checking' | 'available' | 'taken' | 'invalid'>('idle');
  const [deletingPortId, setDeletingPortId] = useState<string | null>(null);

  // Logs channel state
  const [logChannelId, setLogChannelId] = useState<string | null>(null);
  const [logChannelSaving, setLogChannelSaving] = useState(false);
  const [chatChannels, setChatChannels] = useState<{ id: string; name: string; projectName?: string }[]>([]);

  // Prompts state
  const [promptsLoading, setPromptsLoading] = useState(false);
  const [promptsSaving, setPromptsSaving] = useState(false);
  const [baseSystemPrompt, setBaseSystemPrompt] = useState('');
  const [customSystemPrompt, setCustomSystemPrompt] = useState<string | null>(null);
  const [editingPrompt, setEditingPrompt] = useState('');
  const [promptViewMode, setPromptViewMode] = useState<'effective' | 'base' | 'custom'>('effective');
  const [effectivePrompt, setEffectivePrompt] = useState('');
  const [promptDynamicParts, setPromptDynamicParts] = useState<Record<string, string>>({});

  const [sessionTokenExpiry, setSessionTokenExpiry] = useState<number>(86400);
  const [sessionExpirySaving, setSessionExpirySaving] = useState(false);
  const [sessionExpirySaved, setSessionExpirySaved] = useState(false);
  const [sessionExpiryError, setSessionExpiryError] = useState<string | null>(null);

  // Load current session token expiry from server. It is the lifetime of the
  // workspace session token RunHQ's cloud mints; Community signs in with the
  // server's own cookie session and has no such token (nor the row).
  useEffect(() => {
    if (IS_COMMUNITY) return;
    const loadSessionExpiry = async () => {
      try {
        const conn = workspaceConnection();
        if (!conn) return;
        const res = await fetch(conn.buildUrl('/api/session-settings'), { headers: conn.getHeaders() });
        if (res.ok) {
          const data = await res.json();
          if (data.sessionTokenExpirySeconds) {
            setSessionTokenExpiry(data.sessionTokenExpirySeconds);
          }
        }
      } catch {
        // Use default on error
      }
    };
    loadSessionExpiry();
  }, []);

  // Translated versions of module-level config arrays
  const SECTIONS = useMemo(() =>
    SECTION_DEFS.map(s => ({ ...s, label: t(s.labelKey) })),
    [t]
  );

  const REGIONS = useMemo(() =>
    REGION_DEFS.map(r => ({ ...r, label: t(r.labelKey), description: t(r.descriptionKey) })),
    [t]
  );

  const TOOL_CATEGORY_CONFIG = useMemo(() => {
    const result: Record<string, { label: string; description: string; Icon: LucideIcon; bgClass: string; iconClass: string }> = {};
    for (const [key, def] of Object.entries(TOOL_CATEGORY_CONFIG_DEFS)) {
      result[key] = { ...def, label: t(def.labelKey), description: t(def.descriptionKey) };
    }
    return result as Record<ToolCategory, { label: string; description: string; Icon: LucideIcon; bgClass: string; iconClass: string }>;
  }, [t]);

  // Update serverName when currentServer changes
  useEffect(() => {
    if (currentServer) {
      setServerName(currentServer.name);
    }
  }, [currentServer]);

  // Escape goes back — when the page itself is the topmost layer. A layer
  // above it (a dialog, a menu) owns its own Escape, and a field uses it to
  // undo an edit (the server name), so neither should also close the page.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="menu"]')) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      closeSettings();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeSettings]);

  // Another server's settings are unknown again.
  useEffect(() => {
    setServerSettingsLoaded(false);
    setServerSettingsLoadError(null);
  }, [effectiveServerId]);

  // Load server settings when tools / general / agent-defaults / jobs section is
  // selected — once connected. On a cold load (refresh, pasted link) the page
  // mounts before the socket is up; keyed on the URL's server id alone, this
  // fired once into "Not connected", wrote the defaults into state and never
  // asked again. `connected` re-runs it when the connection arrives (and after
  // a reconnect, which is when the values may have changed underneath us).
  useEffect(() => {
    if (!connected) return;
    if ((activeSection === 'tools' || activeSection === 'general' || activeSection === 'agent-defaults' || activeSection === 'jobs') && effectiveServerId) {
      loadServerSettings();
    }
  }, [activeSection, effectiveServerId, connected]);

  // Open the first category with tools on entering the Tools section — once:
  // its rows fold, and a row the owner closed stays closed.
  useEffect(() => {
    if (activeSection === 'tools') {
      const firstWithTools = (Object.keys(TOOL_CATEGORIES) as ToolCategory[]).find(
        cat => TOOL_CATEGORIES[cat].length > 0
      );
      setSelectedCategory((current) => current ?? firstWithTools ?? null);
    }
  }, [activeSection]);

  // Load prompts when prompts section is selected
  useEffect(() => {
    if (activeSection === 'prompts' && effectiveServerId) {
      loadPrompts();
    }
  }, [activeSection, effectiveServerId]);

  // Load members when team section is selected
  // Load members on page load for role checking
  useEffect(() => {
    if (effectiveServerId) {
      loadMembers();
    }
  }, [effectiveServerId]);

  // Load current user info for role checking and display
  useEffect(() => {
    window.server?.cloud?.getAuthState?.().then((authState) => {
      if (authState?.user) {
        setCurrentUserId(authState.user.id);
        setCurrentUser(authState.user);
      }
    });
  }, []);

  // Load region info for remote servers
  useEffect(() => {
    if ((activeSection === 'general' || activeSection === 'machine') && effectiveServerId && cloudRecord) {
      setRegionLoading(true);
      window.server?.cloud?.getServerInfo?.(effectiveServerId)
        .then((result: any) => {
          if (result?.success && result.server) {
            if (result.server.region) {
              setCurrentRegion(result.server.region);
              setSelectedRegion(result.server.region);
            }
            if (result.server.tier) {
              setCurrentTier(result.server.tier);
            }
            const prov = result.server.provider || 'hetzner';
            setCurrentProvider(prov);
            if (result.server.serverUrl) {
              try {
                const url = new URL(result.server.serverUrl);
                setServerIp(url.hostname);
              } catch { /* ignore invalid URLs */ }
            }
            if (result.server.machineId) {
              setMachineId(result.server.machineId);
            }
            if (result.server.rootPassword) {
              setRootPassword(result.server.rootPassword);
            }
            if (result.server.tier) {
              setSelectedTier(`${prov}:${result.server.tier}`);
            }
            if (result.server.volumeSizeGb != null) {
              setCurrentDiskGb(result.server.volumeSizeGb);
            }
            setAutoSuspendEnabled(Boolean(result.server.autoSuspendEnabled));
            if (result.server.autoSuspendIdleMinutes != null) {
              setAutoSuspendIdleMinutes(result.server.autoSuspendIdleMinutes);
            }
            const migrationView = readHostMigrationState(result.server);
            setCapacityBlocked(migrationView.kind !== 'none');
            setCapacityBlockReason(migrationView.kind === 'blocked' ? migrationView.reason : null);
            setHostMigrationInProgress(migrationView.kind === 'migrating');
            setMigrationFailure(migrationView.kind === 'blocked' ? migrationView.lastFailure : null);
            setServerStatus(result.server.status ?? null);
            // The app-store copy was captured from /session at connect time and
            // goes stale as soon as a newer image ships, so refresh it here.
            // Older API deployments omit the field — keep what we already know
            // rather than blanking the update banner.
            if (result.server.latestServerVersion) {
              useAppStore.getState().setLatestServerVersion(result.server.latestServerVersion);
            }
          }
        })
        .catch((err: any) => console.error('Failed to load region info:', err))
        .finally(() => setRegionLoading(false));
    }
  }, [activeSection, effectiveServerId, cloudRecord]);

  // Re-probe the version the machine is actually running whenever the machine
  // section is opened. Layout fetches it once per connection, so an update
  // applied since then (from here or from another tab) would otherwise only
  // show up after a full page reload.
  useEffect(() => {
    if (activeSection !== 'machine') return;
    window.server?.getServerInfo?.()
      .then((info: any) => applyServerInfo(info ?? null))
      .catch((err: any) => console.error('Failed to refresh server version:', err));
  }, [activeSection, effectiveServerId, applyServerInfo]);

  // Load machine usage for machine section
  useEffect(() => {
    if (activeSection === 'machine' && effectiveServerId && cloudRecord) {
      window.server?.cloud?.getMachineUsage?.(effectiveServerId)
        .then((result: any) => {
          if (result && !result.error) {
            setMachineUsage(result);
          }
        })
        .catch((err: any) => console.error('Failed to load machine usage:', err));
    }
  }, [activeSection, effectiveServerId, cloudRecord]);

  // Load public ports for remote servers
  useEffect(() => {
    if (activeSection === 'ports' && effectiveServerId && cloudRecord) {
      setPortsLoading(true);
      window.server?.cloud?.listPublicPorts?.(effectiveServerId)
        .then((result: any) => {
          if (result?.success && result.portMappings) {
            setPortMappings(result.portMappings);
            setPortsDomain(result.domain ?? null);
          }
        })
        .catch((err: any) => console.error('Failed to load public ports:', err))
        .finally(() => setPortsLoading(false));
    }
  }, [activeSection, effectiveServerId, cloudRecord]);

  // Load chat channels and current logChannelId when logs section is active
  useEffect(() => {
    if (activeSection !== 'logs' || !effectiveServerId) return;
    // Load channels and projects to build the dropdown
    Promise.all([
      window.server.channels?.list?.() ?? Promise.resolve([]),
      (window.server as any).projects?.list?.() ?? Promise.resolve([]),
    ]).then(([channels, projectsList]: [any[], any[]]) => {
      const projectMap = new Map<string, string>();
      for (const p of projectsList || []) {
        projectMap.set(p.id, p.name);
      }
      // Only show chat-type channels (excludes todo, preview, browser, files, etc.)
      const chatOnly = (channels || []).filter((c: any) =>
        c.type === 'chat'
      );
      setChatChannels(chatOnly.map((c: any) => ({
        id: c.id,
        name: c.name,
        projectName: c.projectId ? projectMap.get(c.projectId) : undefined,
      })));
    }).catch(() => {});
    // Load current setting
    window.server.serverSettings?.get?.().then((result: any) => {
      if (result?.success && result.settings) {
        setLogChannelId(result.settings.logChannelId || null);
      }
    }).catch(() => {});
  }, [activeSection, effectiveServerId]);

  // Debounced subdomain availability check
  useEffect(() => {
    if (!newSubdomain || newSubdomain.length < 3) {
      setSubdomainStatus(newSubdomain ? 'invalid' : 'idle');
      return;
    }
    // Basic client-side validation
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(newSubdomain)) {
      setSubdomainStatus('invalid');
      return;
    }

    setSubdomainStatus('checking');
    const timer = setTimeout(async () => {
      try {
        const result = await window.server?.cloud?.checkSubdomain?.(newSubdomain);
        if (result?.available) {
          setSubdomainStatus('available');
        } else {
          setSubdomainStatus(result?.error ? 'invalid' : 'taken');
        }
      } catch {
        setSubdomainStatus('idle');
      }
    }, 500);

    return () => clearTimeout(timer);
  }, [newSubdomain]);

  const loadServerSettings = async () => {
    if (!effectiveServerId) return;
    setToolsLoading(true);
    try {
      const result = await window.server?.serverSettings?.get() as { success: boolean; error?: string; settings?: any; effectiveSystemPrompt?: string; auditDefaults?: ResolvedAuditDefaults };
      setAuditDefaults(result?.auditDefaults ?? null);
      if (result?.success && result.settings) {
        setEnabledCategories(result.settings.enabledToolCategories || getDefaultCategories());
        setDefaultTaskUseWorktree(result.settings.defaultTaskUseWorktree ?? true);
        setIsolateJobs(result.settings.isolateJobs === true);
        setCpuQueueEnabled(Boolean(result.settings.cpuQueueEnabled));
        setCpuQueueThreshold(Number(result.settings.cpuQueueThreshold ?? 70));
        setMemoryQueueEnabled(Boolean(result.settings.memoryQueueEnabled));
        setMemoryQueueThreshold(Number(result.settings.memoryQueueThreshold ?? 80));
        setAuditEngine(result.settings.auditEngine ?? null);
        setAuditClaudeModel(result.settings.auditClaudeModel ?? null);
        setAuditClaudeThinkingEffort(result.settings.auditClaudeThinkingEffort ?? null);
        setAuditCodexModel(result.settings.auditCodexModel ?? null);
        setAuditCodexThinkingEffort(result.settings.auditCodexThinkingEffort ?? null);
        setServerSettingsLoaded(true);
        setServerSettingsLoadError(null);
      } else {
        // Not the server's settings — leave the form unshown (or, after a
        // reconnect, showing the last real values) rather than default it.
        setServerSettingsLoadError(result?.error || 'Unknown error');
      }
    } catch (err) {
      console.error('Failed to load server settings:', err);
      setAuditDefaults(null);
      setServerSettingsLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setToolsLoading(false);
    }
  };

  /**
   * What the settings-only sections show in place of the form until the
   * server's settings are in hand. Rendered by the desktop Agent defaults body
   * and the mobile Tools body; both hide their controls on the same gate.
   */
  const renderServerSettingsGate = () => {
    if (serverSettingsGate === 'disconnected') {
      return (
        <Notice icon={<WifiOff className="h-5 w-5 text-slate-500" />} title={t('serverSettingsDisconnected')}>
          {t('serverSettingsDisconnectedHint')}
        </Notice>
      );
    }
    if (serverSettingsGate === 'failed') {
      return (
        <Notice
          role="alert"
          icon={<AlertTriangle className="h-5 w-5 text-amber-300" />}
          title={t('serverSettingsLoadFailed')}
          action={
            <button type="button" onClick={() => { void loadServerSettings(); }} className={SECONDARY_BUTTON}>
              <RefreshCw className="h-3.5 w-3.5" />
              {t('tryAgain')}
            </button>
          }
        >
          {serverSettingsLoadError}
        </Notice>
      );
    }
    return <Notice loading>{t('loading')}</Notice>;
  };

  const getDefaultCategories = (): Record<ToolCategory, boolean> => {
    const categories: Record<string, boolean> = {};
    for (const cat of Object.keys(TOOL_CATEGORIES)) {
      categories[cat] = true;
    }
    return categories as Record<ToolCategory, boolean>;
  };

  const loadPrompts = async () => {
    if (!effectiveServerId) return;
    setPromptsLoading(true);
    try {
      const result = await (window.server as any)?.prompts?.get();
      if (result?.success && result.prompts) {
        setBaseSystemPrompt(result.prompts.baseSystemPrompt || '');
        setCustomSystemPrompt(result.prompts.customSystemPrompt);
        setEffectivePrompt(result.prompts.effectivePrompt || '');
        setPromptDynamicParts(result.prompts.dynamicParts || {});
        // Initialize editor with custom prompt if exists, otherwise base
        setEditingPrompt(result.prompts.customSystemPrompt || result.prompts.baseSystemPrompt || '');
      }
    } catch (err) {
      console.error('Failed to load prompts:', err);
    } finally {
      setPromptsLoading(false);
    }
  };

  const saveCustomPrompt = async () => {
    if (!effectiveServerId) return;
    setPromptsSaving(true);
    try {
      const result = await (window.server as any)?.prompts?.update(editingPrompt || null);
      if (result?.success) {
        setCustomSystemPrompt(editingPrompt || null);
        if (result.effectivePrompt) {
          setEffectivePrompt(result.effectivePrompt);
        }
        // Reload to get fresh state
        await loadPrompts();
      }
    } catch (err) {
      console.error('Failed to save prompt:', err);
    } finally {
      setPromptsSaving(false);
    }
  };

  const resetToDefault = async () => {
    if (!effectiveServerId) return;
    setPromptsSaving(true);
    try {
      const result = await (window.server as any)?.prompts?.update(null);
      if (result?.success) {
        setCustomSystemPrompt(null);
        setEditingPrompt(baseSystemPrompt);
        if (result.effectivePrompt) {
          setEffectivePrompt(result.effectivePrompt);
        }
        await loadPrompts();
      }
    } catch (err) {
      console.error('Failed to reset prompt:', err);
    } finally {
      setPromptsSaving(false);
    }
  };

  const loadMembers = async () => {
    if (!effectiveServerId) return;
    setMembersLoading(true);
    try {
      const result = await window.server?.cloud?.getServerMembers(effectiveServerId);
      if (result?.success && result.members) {
        // Members can arrive twice from the API; keep one per user.
        const seen = new Set<string>();
        const dedupedMembers: typeof result.members = [];
        for (const m of result.members) {
          if (!seen.has(m.user.id)) {
            seen.add(m.user.id);
            dedupedMembers.push(m);
          }
        }
        setMembers(dedupedMembers.map(m => ({
          user: {
            id: m.user.id,
            email: m.user.email || null,
            name: m.user.name || null,
            avatarUrl: m.user.avatarUrl || null,
            mfaEnabled: m.user.mfaEnabled === true,
          },
          role: (m.role === 'owner' ? 'owner' : 'member') as 'owner' | 'member',
        })));
      } else {
        setMembers([]);
      }
    } catch (err) {
      console.error('Failed to load members:', err);
      setMembers([]);
    } finally {
      setMembersLoading(false);
    }
  };

  const handleSaveName = async () => {
    if (!currentServer || !serverName.trim() || serverName.trim() === currentServer.name) return;
    setSavingName(true);
    try {
      await renameServer(currentServer.id, serverName.trim());
    } catch (err) {
      console.error('Failed to rename server:', err);
    } finally {
      setSavingName(false);
    }
  };

  const handleSaveSessionExpiry = async (value: number) => {
    setSessionTokenExpiry(value);
    setSessionExpirySaving(true);
    setSessionExpirySaved(false);
    setSessionExpiryError(null);
    try {
      const conn = workspaceConnection();
      if (!conn) throw new Error('Not connected');
      const res = await fetch(conn.buildUrl('/api/session-settings'), {
        method: 'PATCH',
        headers: conn.getHeaders('application/json'),
        body: JSON.stringify({ sessionTokenExpirySeconds: value }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setSessionExpiryError(data.error || t('sessionExpiryError'));
        return;
      }
      setSessionExpirySaved(true);
      setTimeout(() => setSessionExpirySaved(false), 2000);
    } catch {
      setSessionExpiryError(t('sessionExpiryError'));
    } finally {
      setSessionExpirySaving(false);
    }
  };

  const handleToggleCategory = async (category: ToolCategory) => {
    if (!enabledCategories) return;
    const newCategories = { ...enabledCategories, [category]: !enabledCategories[category] };
    setEnabledCategories(newCategories);

    setSavingTools(true);
    try {
      await window.server?.serverSettings?.update({
        enabledToolCategories: newCategories,
      });
    } catch (err) {
      console.error('Failed to save tool settings:', err);
      // Revert on error
      setEnabledCategories(enabledCategories);
    } finally {
      setSavingTools(false);
    }
  };

  const handleEnableAllTools = async () => {
    const allEnabled = getDefaultCategories();
    setEnabledCategories(allEnabled);

    setSavingTools(true);
    try {
      await window.server?.serverSettings?.update({
        enabledToolCategories: null, // null means all enabled
      });
    } catch (err) {
      console.error('Failed to enable all tools:', err);
    } finally {
      setSavingTools(false);
    }
  };

  const patchServerSettings = useServerSettingsStore((s) => s.patch);

  const handleDefaultTaskUseWorktreeChange = async (value: boolean) => {
    const previous = defaultTaskUseWorktree;
    setDefaultTaskUseWorktree(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ defaultTaskUseWorktree: value });
      if (!result?.success) {
        throw new Error(result?.error || 'Failed to save');
      }
      patchServerSettings({ defaultTaskUseWorktree: value });
    } catch (err) {
      console.error('Failed to save defaultTaskUseWorktree:', err);
      setDefaultTaskUseWorktree(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  // Which engine finds a PR's issues in an audit. null = inherit the server
  // default (RUNHQ_AUDIT_ENGINE). Applies to the next audit — no restart.
  const handleAuditEngineChange = async (value: AuditEngineKind | null) => {
    const previous = auditEngine;
    setAuditEngine(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ auditEngine: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ auditEngine: value });
    } catch (err) {
      console.error('Failed to save auditEngine:', err);
      setAuditEngine(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleAuditClaudeModelChange = async (value: AuditClaudeModel | null) => {
    const previous = auditClaudeModel;
    setAuditClaudeModel(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ auditClaudeModel: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ auditClaudeModel: value });
    } catch (err) {
      console.error('Failed to save auditClaudeModel:', err);
      setAuditClaudeModel(previous);
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleAuditClaudeThinkingEffortChange = async (value: AuditClaudeThinkingEffort | null) => {
    const previous = auditClaudeThinkingEffort;
    setAuditClaudeThinkingEffort(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ auditClaudeThinkingEffort: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ auditClaudeThinkingEffort: value });
    } catch (err) {
      console.error('Failed to save auditClaudeThinkingEffort:', err);
      setAuditClaudeThinkingEffort(previous);
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleAuditCodexModelChange = async (value: AuditCodexModel | null) => {
    const previous = auditCodexModel;
    setAuditCodexModel(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ auditCodexModel: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ auditCodexModel: value });
    } catch (err) {
      console.error('Failed to save auditCodexModel:', err);
      setAuditCodexModel(previous);
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleAuditCodexThinkingEffortChange = async (value: AuditCodexThinkingEffort | null) => {
    const previous = auditCodexThinkingEffort;
    setAuditCodexThinkingEffort(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ auditCodexThinkingEffort: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ auditCodexThinkingEffort: value });
    } catch (err) {
      console.error('Failed to save auditCodexThinkingEffort:', err);
      setAuditCodexThinkingEffort(previous);
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleIsolateJobsChange = async (value: boolean) => {
    const previous = isolateJobs;
    setIsolateJobs(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ isolateJobs: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ isolateJobs: value });
    } catch (err) {
      console.error('Failed to save isolateJobs:', err);
      setIsolateJobs(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleCpuQueueEnabledChange = async (value: boolean) => {
    const previous = cpuQueueEnabled;
    setCpuQueueEnabled(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ cpuQueueEnabled: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ cpuQueueEnabled: value });
    } catch (err) {
      console.error('Failed to save cpuQueueEnabled:', err);
      setCpuQueueEnabled(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleCpuQueueThresholdChange = async (raw: number) => {
    const previous = cpuQueueThreshold;
    const value = Math.min(95, Math.max(50, Math.round(Number.isFinite(raw) ? raw : 70)));
    setCpuQueueThreshold(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ cpuQueueThreshold: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ cpuQueueThreshold: value });
    } catch (err) {
      console.error('Failed to save cpuQueueThreshold:', err);
      setCpuQueueThreshold(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleMemoryQueueEnabledChange = async (value: boolean) => {
    const previous = memoryQueueEnabled;
    setMemoryQueueEnabled(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ memoryQueueEnabled: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ memoryQueueEnabled: value });
    } catch (err) {
      console.error('Failed to save memoryQueueEnabled:', err);
      setMemoryQueueEnabled(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleMemoryQueueThresholdChange = async (raw: number) => {
    const previous = memoryQueueThreshold;
    const value = Math.min(95, Math.max(50, Math.round(Number.isFinite(raw) ? raw : 80)));
    setMemoryQueueThreshold(value);
    setSavingAgentDefaults(true);
    try {
      const result = await window.server?.serverSettings?.update({ memoryQueueThreshold: value });
      if (!result?.success) throw new Error(result?.error || 'Failed to save');
      patchServerSettings({ memoryQueueThreshold: value });
    } catch (err) {
      console.error('Failed to save memoryQueueThreshold:', err);
      setMemoryQueueThreshold(previous); // Revert on error
    } finally {
      setSavingAgentDefaults(false);
    }
  };

  const handleRemoveMember = async (userId: string, memberName: string) => {
    if (!currentServer) return;
    if (!confirm(`Remove ${memberName} from this server?`)) return;
    try {
      const result = await window.server?.cloud?.removeServerMember(currentServer.id, userId);
      if (result?.success) {
        await loadMembers();
      } else {
        console.error('Failed to remove member:', result?.error);
      }
    } catch (err) {
      console.error('Failed to remove member:', err);
    }
  };

  const handleResetTwoFactor = async (userId: string, memberName: string) => {
    if (!currentServer) return;
    if (!confirm(`Reset ${memberName}'s 2FA? Their authenticator app, passkeys and recovery codes stop working. They sign in with their password and set 2FA up again. They'll get an email.`)) return;
    const result = await window.server?.cloud?.resetServerMemberTwoFactor(currentServer.id, userId);
    if (result?.success) await loadMembers();
    else alert(`Couldn't reset ${memberName}'s 2FA: ${result?.error ?? 'no answer'}`);
  };

  const [banTarget, setBanTarget] = useState<{ userId: string; name: string } | null>(null);

  const handleBanMember = (userId: string, memberName: string) => {
    if (!currentServer) return;
    setBanTarget({ userId, name: memberName });
  };

  const executeBan = async (reason: string, deleteHours: number) => {
    if (!currentServer || !banTarget) return;
    setBanTarget(null);
    try {
      const result = await window.server?.cloud?.banServerMember(
        currentServer.id,
        banTarget.userId,
        reason || undefined,
        deleteHours || undefined,
      );
      if (result?.success) {
        await loadMembers();
      } else {
        console.error('Failed to ban member:', result?.error);
      }
    } catch (err) {
      console.error('Failed to ban member:', err);
    }
  };

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleDeleteServer = async (confirmedServerName: string) => {
    if (!currentServer) return;
    setDeleteError(null);
    try {
      const localConfig = await window.server?.localServer?.getConfig(currentServer.id);
      if (localConfig) {
        await window.server?.localServer?.stop();
        await window.server?.localServer?.clearConfig(currentServer.id);
        await window.server?.session?.clear();
      }
      await deleteServer(currentServer.id, confirmedServerName);
      void useServerStore.getState().fetchCloudServers();
      navigate('/');
    } catch (err) {
      console.error('Failed to delete server:', err);
      setDeleteError(t(deleteRefusalKey(err)));
    }
  };

  const handleChangeRegion = async () => {
    if (!effectiveServerId || !selectedRegion || selectedRegion === currentRegion) return;
    setShowRegionConfirm(false);
    setChangingRegion(true);
    setRegionError(null);
    try {
      const result = await window.server?.cloud?.changeRegion?.(effectiveServerId, selectedRegion) as any;
      if (result?.success) {
        // Region change started - reload the page to show the provisioning loading state
        // The API now returns immediately and provisions in the background
        window.location.reload();
      } else {
        setRegionError(withoutPurchaseWording(result?.error) || 'Failed to change region');
        setSelectedRegion(currentRegion || '');
        setChangingRegion(false);
      }
    } catch (err) {
      setRegionError(String(err));
      setSelectedRegion(currentRegion || '');
      setChangingRegion(false);
    }
  };

  const handleChangeTier = async () => {
    if (!effectiveServerId || !selectedTier) return;
    const [newProvider, newTierKey] = selectedTier.split(':');
    if (newProvider === currentProvider && newTierKey === currentTier) return;
    setShowTierConfirm(false);
    setChangingTier(true);
    setTierError(null);
    try {
      const result = await window.server?.cloud?.changeTier?.(effectiveServerId, newTierKey) as any;
      if (result?.success) {
        window.location.reload();
      } else {
        setTierError(withoutPurchaseWording(result?.error) || 'Failed to change tier');
        setSelectedTier(`${currentProvider}:${currentTier || 'shared-4x-4gb'}`);
        setChangingTier(false);
      }
    } catch (err) {
      setTierError(String(err));
      setSelectedTier(`${currentProvider}:${currentTier || 'shared-4x-4gb'}`);
      setChangingTier(false);
    }
  };

  const handleSetAutoSuspend = async (nextValue: boolean, idleMinutes?: number) => {
    if (!effectiveServerId || savingAutoSuspend) return;
    if (nextValue === autoSuspendEnabled && idleMinutes === undefined) return;

    const prevEnabled = autoSuspendEnabled;
    const prevMinutes = autoSuspendIdleMinutes;
    setAutoSuspendEnabled(nextValue);
    if (idleMinutes !== undefined) setAutoSuspendIdleMinutes(idleMinutes);
    setSavingAutoSuspend(true);
    setAutoSuspendError(null);

    try {
      const result = await window.server?.cloud?.setAutoSuspend?.(effectiveServerId, nextValue, idleMinutes) as any;
      if (!result?.success) {
        setAutoSuspendEnabled(prevEnabled);
        setAutoSuspendIdleMinutes(prevMinutes);
        setAutoSuspendError(result?.error || 'Failed to update auto-suspend setting');
      }
    } catch (err) {
      setAutoSuspendEnabled(prevEnabled);
      setAutoSuspendIdleMinutes(prevMinutes);
      setAutoSuspendError(String(err));
    } finally {
      setSavingAutoSuspend(false);
    }
  };

  const handleRestartMachine = async () => {
    if (!effectiveServerId || restartingMachine) return;

    setRestartingMachine(true);
    setRestartMachineError(null);
    setRestartMachineSuccess(null);
    setBusyOpKey(null);

    try {
      const result = await window.server?.cloud?.restartMachine?.(effectiveServerId) as any;
      if (!result?.success) {
        setRestartMachineError(result?.error || 'Failed to restart machine');
        setBusyOpKey(busyOpLabelKey(result));
        return;
      }
      setRestartMachineSuccess('Machine restarted successfully.');
    } catch (err) {
      setRestartMachineError(String(err));
    } finally {
      setRestartingMachine(false);
    }
  };

  const handleUpdateServer = async () => {
    if (!effectiveServerId || isUpdatingServer) return;

    setIsUpdatingServer(true);
    setUpdateServerError(null);
    setUpdateServerSuccess(null);

    try {
      const result = await window.server?.cloud?.updateMachineImage?.(effectiveServerId) as any;
      if (!result?.success) {
        setUpdateServerError(result?.error || 'Failed to update server');
        return;
      }
      if (latestServerVersion) setServerVersion(latestServerVersion);
      setUpdateServerSuccess('Server updated successfully.');
    } catch (err) {
      setUpdateServerError(String(err));
    } finally {
      setIsUpdatingServer(false);
    }
  };

  const handleRebuildMachine = async () => {
    if (!effectiveServerId || rebuildingMachine) return;

    setRebuildingMachine(true);
    setRebuildMachineError(null);
    setShowRebuildConfirm(false);
    setBusyOpKey(null);

    try {
      const result = await window.server?.cloud?.rebuildMachine?.(effectiveServerId) as any;
      if (!result?.success) {
        setRebuildMachineError(result?.error || 'Failed to rebuild machine');
        setBusyOpKey(busyOpLabelKey(result));
        return;
      }
      // Navigate back to server page since the server will be reprovisioning
      navigate(`/server/${effectiveServerId}`);
    } catch (err) {
      setRebuildMachineError(String(err));
    } finally {
      setRebuildingMachine(false);
    }
  };

  const handleCreatePort = async () => {
    if (!effectiveServerId || !newSubdomain || !newPort) return;
    const portNum = parseInt(newPort, 10);
    if (isNaN(portNum)) {
      setPortError('Port must be a number');
      return;
    }

    setCreatingPort(true);
    setPortError(null);
    try {
      const result = await window.server?.cloud?.createPublicPort?.(effectiveServerId, {
        subdomain: newSubdomain.toLowerCase(),
        port: portNum,
        label: newPortLabel || undefined,
      }) as any;

      if (result?.success && result.portMapping) {
        setPortMappings(prev => [...prev, result.portMapping]);
        setNewSubdomain('');
        setNewPort('');
        setNewPortLabel('');
        setSubdomainStatus('idle');
      } else {
        setPortError(result?.error || 'Failed to create port mapping');
      }
    } catch (err) {
      setPortError(String(err));
    } finally {
      setCreatingPort(false);
    }
  };

  const handleDeletePort = async (portId: string) => {
    if (!effectiveServerId) return;
    setDeletingPortId(portId);
    try {
      const result = await window.server?.cloud?.deletePublicPort?.(effectiveServerId, portId) as any;
      if (result?.success) {
        setPortMappings(prev => prev.filter(p => p.id !== portId));
      }
    } catch (err) {
      console.error('Failed to delete port mapping:', err);
    } finally {
      setDeletingPortId(null);
    }
  };

  // Permission check: use resolved permissions from the connected server (owner
  // gets god-mode, others via server roles). Platform super-admins (the
  // admin_users platform flag, distinct from per-server roles) can access every
  // server's settings, so they're always treated as admin on this page — the
  // RunHQ cloud API authorizes their edits regardless of workspace membership.
  const isServerOwnerOrAdmin = useIsAdmin();
  const isPlatformAdmin = useAuthStore((s) => s.user?.isAdmin === true);
  const isOwnerOrAdmin = isServerOwnerOrAdmin || isPlatformAdmin;
  // A host migration / region change / rebuild parks the server in
  // 'provisioning'. Restarting or rebuilding during one relaunches a machine
  // whose disk is mid-block-copy (→ torn copy), so don't offer either. The BE
  // also refuses these calls; this just stops a human from triggering the race.
  const structuralOpInProgress = serverStatus === 'provisioning';
  const currentUserRole = isLocalDev
    ? 'owner'
    // Community's server: the local account's role, as the server listing carries it (edition/singleServer).
    : isSingleServer
      ? (serverFromStore?.role ?? 'member')
    : currentUserId && members.length > 0
      ? (members.find(m => m.user.id === currentUserId)?.role || 'member')
      : 'member';

  // The server owner — the account billed for all AI usage and machine costs on
  // this server (owner-pays). Surfaced in the General section so members can
  // always see whose account a server belongs to.
  const ownerMember = members.find(m => m.role === 'owner') ?? null;
  const ownerIsCurrentUser = !!ownerMember && !!currentUserId && ownerMember.user.id === currentUserId;

  const enabledCount = enabledCategories
    ? Object.values(enabledCategories).filter(Boolean).length
    : Object.keys(TOOL_CATEGORIES).length;
  const totalCategories = Object.keys(TOOL_CATEGORIES).length;
  const totalTools = Object.values(TOOL_CATEGORIES).reduce((sum, tools) => sum + tools.length, 0);

  // Remote-only sections (Machine, Public Ports) operate a machine RunHQ runs.
  // A local-dev server has none, and neither does a workspace on the user's
  // own machine (BYOD): nothing here can resize, restart or migrate someone
  // else's hardware.
  const isByod = isByodServer(currentServer as { deploymentType?: string | null } | null);
  // The member's computer it runs on; null for every other workspace.
  const runsOnComputer = serverFromStore?.computer ?? null;
  const hasRunhqMachine = cloudRecord && !isByod;

  // A shared or stale `?section=` link may point at a remote-only section that
  // doesn't exist for this server. Fall back to the default so a refresh never
  // lands on a blank body. (Both inputs are known synchronously; the admin-only
  // gate resolves asynchronously so we deliberately don't reactively reset on
  // it — those sections gate their own bodies.) Must stay above the no-server
  // early return: hooks after a conditional return crash with React #310 once
  // the server list loads.
  useEffect(() => {
    const target = SECTIONS.find((s) => s.id === activeSection);
    if ((target?.remoteOnly && !hasRunhqMachine) || (target?.cloudOnly && IS_COMMUNITY) || (target?.communityOnly && !IS_COMMUNITY)) {
      setActiveSection('general');
    }
    // A section the server's edition does not back, once its GET /info answered.
    if (target?.capability && serverEdition && !serverEdition.capabilities.has(target.capability)) {
      setActiveSection('general');
    }
    // A section whose feature this server does not have, once its GET /info answered (serverVersion comes with it).
    if (target?.feature && serverVersion && serverFeatures[target.feature] !== true) {
      setActiveSection('general');
    }
  }, [activeSection, hasRunhqMachine, setActiveSection, SECTIONS, serverVersion, serverFeatures, serverEdition]);

  if (!currentServer || !effectiveServerId) {
    return (
      <div className="h-full flex items-center justify-center bg-slate-900">
        <p className="text-slate-500">{t('noServerSelected')}</p>
      </div>
    );
  }

  const filteredSections = SECTIONS.filter(s => {
    if (s.cloudOnly && IS_COMMUNITY) return false;
    if (s.communityOnly && !IS_COMMUNITY) return false;
    if (s.capability && !serverEdition?.capabilities.has(s.capability)) return false;
    if (s.remoteOnly && !hasRunhqMachine) return false;
    if (s.adminOnly && !isOwnerOrAdmin) return false;
    if (s.feature && serverFeatures[s.feature] !== true) return false;
    return true;
  });
  const activeSectionItem = filteredSections.find((s) => s.id === activeSection);

  const restricted = (hintKey: string) => (
    <Notice icon={<Lock className="h-5 w-5 text-slate-500" />} title={t('accessRestricted')}>{t(hintKey)}</Notice>
  );
  const loadingNotice = <Notice loading>{t('loading')}</Notice>;
  const sectionMeta = activeSectionItem ?? filteredSections[0];
  const railGroups: RailGroup<SettingsSection>[] = SERVER_SETTINGS_GROUPS
    .map((group) => ({
      label: t(group.labelKey),
      items: filteredSections.filter((s) => s.group === group.id).map((s) => ({ id: s.id, label: s.label })),
    }))
    .filter((group) => group.items.length > 0);
  const tierSpec = getTierSpec(currentTier || 'shared-4x-4gb', currentProvider);
  // Billed prices for this server's region, from the cloud BE's rate card.
  const rateOf = (tierKey: string) => machineRate(machineRates, currentRegion, tierKey);
  const currentTierRate = tierSpec ? rateOf(tierSpec.tierKey) : undefined;
  const machineOnline = !!machineUsage?.machineStartedAt;
  const uptimeLabel = machineUsage?.machineStartedAt && machineUsage.uptimeMinutes !== null
    ? (machineUsage.uptimeMinutes < 60
      ? `${machineUsage.uptimeMinutes}m`
      : `${Math.floor(machineUsage.uptimeMinutes / 60)}h ${machineUsage.uptimeMinutes % 60}m`)
    : null;

  const page = (children: React.ReactNode, opts: { aside?: React.ReactNode; wide?: boolean } = {}) => (
    <SettingsPage title={sectionMeta?.label ?? ''} purpose={sectionMeta ? t(sectionMeta.purposeKey) : ''} aside={opts.aside} wide={opts.wide}>
      {children}
    </SettingsPage>
  );

  return (
    <SettingsShell
      testId="server-settings"
      onClose={closeSettings}
      closeLabel={t('close')}
      rail={
        <SettingsRail
          title={t('serverSettings')}
          subtitle={currentServer.name}
          label={t('serverSettings')}
          groups={railGroups}
          active={activeSection}
          onSelect={setActiveSection}
        />
      }
    >
      {/* General */}
      {activeSection === 'general' && page(
        !isOwnerOrAdmin && membersLoading ? loadingNotice
        : !isOwnerOrAdmin ? restricted('accessRestrictedSettings')
        : (
          <>
            <SettingsSection title={t('serverDetails')}>
              <FormRow label={t('serverIcon')}>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowIconPicker(!showIconPicker)}
                    aria-label={t('clickToChangeIcon')}
                    aria-expanded={showIconPicker}
                    className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-xl border border-slate-600 bg-slate-900 text-2xl text-slate-200 transition-colors hover:border-slate-500"
                  >
                    {serverIcon?.startsWith('data:') ? (
                      <img src={serverIcon} alt="icon" className="h-full w-full object-cover" />
                    ) : (
                      serverIcon || currentServer.name.charAt(0).toUpperCase()
                    )}
                  </button>
                </div>
                <button type="button" onClick={() => setShowIconPicker(!showIconPicker)} className={SECONDARY_BUTTON}>
                  {t('change')}
                </button>
                {serverIcon && <LinkButton onClick={handleClearIcon}>{t('resetToDefault')}</LinkButton>}
              </FormRow>
              {showIconPicker && (
                <div className="space-y-2 rounded-lg border border-slate-700/70 bg-slate-900/60 p-3 sm:ml-[11.5rem]">
                  <div className="grid grid-cols-6 gap-1 sm:grid-cols-10">
                    {['🐟','🐠','🐡','🦈','🐋','🐙','🦀','🐚','🌊','🔥','🚀','⚡','💎','🎯','🎮','🤖','💻','🔬','📊','📈','🏗️','⚙️','🛠️','🎨','🎵','🎲','🧪','🔮','🌟','💡'].map(emoji => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => handleSetIcon(emoji)}
                        className={`flex h-9 w-9 items-center justify-center rounded-lg text-xl transition-colors hover:bg-slate-700/60 ${serverIcon === emoji ? 'bg-blue-900/50 ring-1 ring-blue-300/70' : ''}`}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                  <button type="button" onClick={() => iconFileInputRef.current?.click()} className={SECONDARY_BUTTON}>
                    <Upload className="h-3.5 w-3.5" />
                    {t('uploadImage')}
                  </button>
                  <input ref={iconFileInputRef} type="file" accept="image/*" className="hidden" onChange={handleIconImageUpload} />
                </div>
              )}

              <FormRow label={t('serverName')} htmlFor="server-name">
                <input
                  id="server-name"
                  type="text"
                  value={serverName}
                  onChange={(e) => setServerName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveName();
                    if (e.key === 'Escape') setServerName(currentServer.name);
                  }}
                  className={`${INPUT} w-72`}
                />
                <EditorButton
                  primary
                  busy={savingName}
                  onClick={handleSaveName}
                  disabled={savingName || !serverName.trim() || serverName.trim() === currentServer.name}
                >
                  {savingName ? t('saving') : t('save')}
                </EditorButton>
              </FormRow>

              {/* The owner — whose account is billed for this server (owner-pays). */}
              <FormRow label={t('serverOwner')} note={t('serverOwnerDesc')}>
                {ownerMember ? (
                  <span className="flex min-w-0 items-center gap-3">
                    <Avatar name={ownerMember.user.name || ownerMember.user.email || '?'} imageUrl={ownerMember.user.avatarUrl} size="sm" />
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-slate-100">
                          {ownerMember.user.name || ownerMember.user.email || t('serverOwnerUnknown')}
                        </span>
                        {ownerIsCurrentUser && <StatusChip tone="good">{t('serverOwnerYou')}</StatusChip>}
                      </span>
                      {ownerMember.user.name && ownerMember.user.email && (
                        <span className="block truncate text-xs text-slate-400">{ownerMember.user.email}</span>
                      )}
                    </span>
                  </span>
                ) : membersLoading ? (
                  <span className="flex items-center gap-2 text-sm text-slate-400"><Loader2 className="h-4 w-4 animate-spin" /> {t('loading')}</span>
                ) : (
                  <span className="text-sm text-slate-400">{t('serverOwnerUnknown')}</span>
                )}
              </FormRow>

              {/* The member's computer it runs on. */}
              {runsOnComputer && (
                <FormRow label={tComputers('runsOnLabel')}>
                  <span className="flex min-w-0 items-center gap-2" data-testid="runs-on-computer">
                    <span className="truncate text-sm text-slate-100">{runsOnComputer.name}</span>
                    <StatusChip tone={runsOnComputer.online ? 'good' : 'neutral'}>
                      {runsOnComputer.online ? tComputers('online') : tComputers('offline')}
                    </StatusChip>
                  </span>
                </FormRow>
              )}

              {!IS_COMMUNITY && (
              <FormRow label={t('sessionTokenExpiry')} htmlFor="session-expiry" note={t('sessionTokenExpiryDesc')}>
                <Select
                  id="session-expiry"
                  value={String(sessionTokenExpiry)}
                  onChange={(e) => handleSaveSessionExpiry(parseInt(e.target.value, 10))}
                  disabled={sessionExpirySaving}
                  className="w-56"
                >
                  <option value="900">{t('sessionExpiry15m')}</option>
                  <option value="1800">{t('sessionExpiry30m')}</option>
                  <option value="3600">{t('sessionExpiry1h')}</option>
                  <option value="21600">{t('sessionExpiry6h')}</option>
                  <option value="86400">{t('sessionExpiry24h')}</option>
                  <option value="259200">{t('sessionExpiry3d')}</option>
                </Select>
                {sessionExpirySaving && <span className="text-xs text-slate-400">{t('sessionExpirySaving')}</span>}
                <Said error={sessionExpiryError} ok={sessionExpirySaved ? t('sessionExpirySaved') : null} />
              </FormRow>
              )}
            </SettingsSection>

            {/* The computer a pasted-line BYOD workspace runs on: its update line. Not for one on a member's
                computer: its host updates and starts it, and a pasted line would make a container beside the one
                it manages. */}
            {currentUserRole === 'owner' && effectiveServerId && isByod && !runsOnComputer && (
              <ByodComputerSection serverId={effectiveServerId} />
            )}

            {/* Hand it over, or delete it. */}
            <SettingsSection title={t('dangerZone')}>
              {currentUserRole === 'owner' && effectiveServerId && (
                // A workspace on the owner's own machine can't change
                // hands: its data lives on their hardware (the BE
                // refuses it too — `not_transferable`).
                isByod ? (
                  <p className="text-xs text-slate-400">{t('byodTransferNotAvailable')}</p>
                ) : (
                  <TransferOwnershipSection serverId={effectiveServerId} />
                )
              )}
              <div className={`flex flex-wrap items-center justify-between gap-3 ${currentUserRole === 'owner' ? 'border-t border-slate-700/70 pt-4' : ''}`}>
                <div className="min-w-0">
                  <p className="text-sm text-slate-200">{t('deleteServerTitle')}</p>
                  <p className="mt-0.5 text-xs text-slate-400">
                    {runsOnComputer ? tComputers('deleteFilesToo', { name: runsOnComputer.name }) : isByod ? t('byodDeleteServerDesc') : t('deleteServerDesc')}
                  </p>
                </div>
                <LinkButton danger onClick={() => setShowDeleteConfirm(true)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('deleteServer')}
                </LinkButton>
              </div>
              {showDeleteConfirm && currentServer && (
                <DeleteServerModal
                  serverName={currentServer.name}
                  description={isByod && !runsOnComputer ? t('byodDeleteConfirmMessage') : t('deleteConfirmMessage')}
                  notice={runsOnComputer ? <ComputerDeleteNotice computerName={runsOnComputer.name} />
                    : isByod && effectiveServerId ? <ByodDeleteNotice serverId={effectiveServerId} /> : undefined}
                  onConfirm={handleDeleteServer}
                  onCancel={() => setShowDeleteConfirm(false)}
                  error={deleteError}
                />
              )}
            </SettingsSection>
          </>
        ),
      )}

      {/* Agent defaults — server-wide defaults applied to every agent on this server */}
      {activeSection === 'agent-defaults' && page(
        !isOwnerOrAdmin ? restricted('accessRestrictedSettings')
        : serverSettingsGate !== 'loaded' ? renderServerSettingsGate()
        : (
          <>
            <SettingsSection title={t('agentDefaultsJobs')}>
              <BusySwitchRow
                label={t('defaultTaskUseWorktree')}
                hint={t('defaultTaskUseWorktreeDesc')}
                on={defaultTaskUseWorktree}
                busy={savingAgentDefaults}
                onToggle={() => handleDefaultTaskUseWorktreeChange(!defaultTaskUseWorktree)}
              />
            </SettingsSection>

            {/* Isolate jobs — one OS user per job. */}
            <SettingsSection title={t('isolateJobsTitle')}>
              <BusySwitchRow
                label={t('isolateJobs')}
                hint={t('isolateJobsDesc')}
                on={isolateJobs}
                busy={savingAgentDefaults}
                onToggle={() => handleIsolateJobsChange(!isolateJobs)}
              />
            </SettingsSection>

            {/* PR audit — which AI finds issues in a PR audit, and how hard it thinks. */}
            <SettingsSection title={t('auditEngineTitle')}>
              <FormRow label={t('auditEngineLabel')} htmlFor="audit-engine" note={t('auditEngineDesc')}>
                <Select
                  id="audit-engine"
                  value={auditEngine ?? ''}
                  aria-busy={savingAgentDefaults}
                  disabled={savingAgentDefaults}
                  onChange={(e) => handleAuditEngineChange((e.target.value || null) as AuditEngineKind | null)}
                  className="w-[26.5rem] max-w-full"
                >
                  <option value="">{auditEngineDefaultLabel(t, auditDefaults)}</option>
                  {AUDIT_ENGINE_KINDS.map((kind) => (
                    <option key={kind} value={kind}>{t(AUDIT_ENGINE_LABEL_KEYS[kind])}</option>
                  ))}
                </Select>
              </FormRow>
              <FormRow label={t('auditClaudeCliTitle')}>
                <Select
                  aria-label={`${t('auditClaudeCliTitle')} ${t('auditModelLabel')}`}
                  value={auditClaudeModel ?? ''}
                  aria-busy={savingAgentDefaults}
                  disabled={savingAgentDefaults}
                  onChange={(e) => handleAuditClaudeModelChange((e.target.value || null) as AuditClaudeModel | null)}
                  className="w-52"
                >
                  <option value="">{auditModelDefaultLabel(t, auditDefaults?.claudeModel, AUDIT_CLAUDE_MODEL_OPTIONS)}</option>
                  {auditClaudeModelMenu(auditClaudeModel).map((option) => (
                    <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
                  ))}
                </Select>
                <Select
                  aria-label={`${t('auditClaudeCliTitle')} ${t('auditEffortLabel')}`}
                  value={auditClaudeThinkingEffort ?? ''}
                  aria-busy={savingAgentDefaults}
                  disabled={savingAgentDefaults}
                  onChange={(e) => handleAuditClaudeThinkingEffortChange((e.target.value || null) as AuditClaudeThinkingEffort | null)}
                  className="w-52"
                >
                  <option value="">{auditEffortDefaultLabel(t, auditDefaults?.claudeThinkingEffort, AUDIT_CLAUDE_EFFORT_OPTIONS)}</option>
                  {AUDIT_CLAUDE_EFFORT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
                  ))}
                </Select>
              </FormRow>
              <FormRow label={t('auditCodexCliTitle')}>
                <Select
                  aria-label={`${t('auditCodexCliTitle')} ${t('auditModelLabel')}`}
                  value={auditCodexModel ?? ''}
                  aria-busy={savingAgentDefaults}
                  disabled={savingAgentDefaults}
                  onChange={(e) => handleAuditCodexModelChange((e.target.value || null) as AuditCodexModel | null)}
                  className="w-52"
                >
                  <option value="">{auditModelDefaultLabel(t, auditDefaults?.codexModel, AUDIT_CODEX_MODEL_OPTIONS)}</option>
                  {AUDIT_CODEX_MODEL_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
                  ))}
                </Select>
                <Select
                  aria-label={`${t('auditCodexCliTitle')} ${t('auditEffortLabel')}`}
                  value={auditCodexThinkingEffort ?? ''}
                  aria-busy={savingAgentDefaults}
                  disabled={savingAgentDefaults}
                  onChange={(e) => handleAuditCodexThinkingEffortChange((e.target.value || null) as AuditCodexThinkingEffort | null)}
                  className="w-52"
                >
                  <option value="">{auditEffortDefaultLabel(t, auditDefaults?.codexThinkingEffort, AUDIT_CODEX_EFFORT_OPTIONS)}</option>
                  {AUDIT_CODEX_EFFORT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
                  ))}
                </Select>
              </FormRow>
            </SettingsSection>
          </>
        ),
      )}

      {/* Jobs — server-wide: when new jobs may start on this machine */}
      {activeSection === 'jobs' && page(
        !isOwnerOrAdmin ? restricted('accessRestrictedSettings')
        : serverSettingsGate !== 'loaded' ? renderServerSettingsGate()
        : (
          <>
            {/* Admission queue (CPU, then memory). Anchored: the queued-job
                panel deep-links here, since this is what its wait is
                governed by — see SERVER_SETTINGS_ANCHORS.jobQueue. */}
            <div id={SERVER_SETTINGS_ANCHORS.jobQueue.id} ref={scrollAnchoredBlockIntoView} className="scroll-mt-4">
              <SettingsSection title={t('jobQueueTitle')}>
                <BusySwitchRow
                  label={t('cpuQueue')}
                  hint={t('cpuQueueDesc')}
                  on={cpuQueueEnabled}
                  busy={savingAgentDefaults}
                  onToggle={() => handleCpuQueueEnabledChange(!cpuQueueEnabled)}
                />
                {cpuQueueEnabled && (
                  <FormRow
                    label={t('cpuQueueThresholdLabel')}
                    htmlFor="cpuQueueThreshold"
                    note={liveSystemUsage?.cpu?.percent != null ? t('cpuQueueLiveCpu', { percent: liveSystemUsage.cpu.percent }) : undefined}
                  >
                    <PercentInput
                      id="cpuQueueThreshold"
                      value={cpuQueueThreshold}
                      disabled={savingAgentDefaults}
                      onChange={setCpuQueueThreshold}
                      onCommit={handleCpuQueueThresholdChange}
                    />
                  </FormRow>
                )}
                <div className="border-t border-slate-700/70 pt-4">
                  <BusySwitchRow
                    label={t('memoryQueue')}
                    hint={t('memoryQueueDesc')}
                    on={memoryQueueEnabled}
                    busy={savingAgentDefaults}
                    onToggle={() => handleMemoryQueueEnabledChange(!memoryQueueEnabled)}
                  />
                </div>
                {memoryQueueEnabled && (
                  <FormRow
                    label={t('memoryQueueThresholdLabel')}
                    htmlFor="memoryQueueThreshold"
                    note={liveSystemUsage?.memory?.usedPercent != null ? t('memoryQueueLiveMemory', { percent: liveSystemUsage.memory.usedPercent }) : undefined}
                  >
                    <PercentInput
                      id="memoryQueueThreshold"
                      value={memoryQueueThreshold}
                      disabled={savingAgentDefaults}
                      onChange={setMemoryQueueThreshold}
                      onCommit={handleMemoryQueueThresholdChange}
                    />
                  </FormRow>
                )}
              </SettingsSection>
            </div>
          </>
        ),
      )}

      {/* Projects */}
      {activeSection === 'projects' && page(<ServerProjectsSection isOwnerOrAdmin={isOwnerOrAdmin} />)}

      {/* Machine (remote only) */}
      {activeSection === 'machine' && page(
        regionLoading ? loadingNotice : (
          <>
            {/* Status: up or not, what it costs, what it runs — and its one everyday action. */}
            <SettingsSection
              title={t('status')}
              badge={<StatusChip tone={machineOnline ? 'good' : 'neutral'}>{machineOnline ? t('online') : t('offline')}</StatusChip>}
              action={
                <button
                  type="button"
                  onClick={handleRestartMachine}
                  disabled={restartingMachine || structuralOpInProgress}
                  className={SECONDARY_BUTTON}
                >
                  <RotateCcw className={`h-3.5 w-3.5 ${restartingMachine ? 'animate-spin' : ''}`} />
                  {restartingMachine ? t('restartingMachine') : t('restartMachine')}
                </button>
              }
            >
              {/* A migration already running takes precedence over the
                  offer to start one: the capacity block stays stamped
                  until the new machine is healthy, so both facts are
                  true at once and only one of them is worth saying. */}
              {isOwnerOrAdmin && capacityBlocked && hostMigrationInProgress && (
                <div role="status" className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2">
                  <p className="text-sm font-medium text-amber-200">{t('migratingHostTitle')}</p>
                  <p className="mt-0.5 text-xs text-slate-300">{t('migratingHostHint')}</p>
                </div>
              )}
              {isOwnerOrAdmin && capacityBlocked && !hostMigrationInProgress && (
                <CapacityBlockedPanel
                  reason={capacityBlockReason}
                  lastFailure={migrationFailure}
                  onMigrate={() => setShowMigrateHost(true)}
                />
              )}
              {showMigrateHost && effectiveServerId && (
                <MigrateHostModal
                  serverId={effectiveServerId}
                  onClose={() => setShowMigrateHost(false)}
                  onMigrationStarted={() => { setShowMigrateHost(false); navigate(buildServerHomePath(effectiveServerId)); }}
                />
              )}
              {/* This server's billed rate, from the meter that charges it. The Mac App Store build shows no prices
                  (platform/purchases.ts), so it has no Cost row. */}
              {purchasesInApp() && <InfoRow label={t('cost')}>
                {machineUsage && <span className="tabular-nums">{formatPrice(machineUsage.hourlyRateCents)}</span>}
                {currentTierRate && (
                  <span className="text-xs tabular-nums text-slate-400">+ {formatDiskMonthly(currentTierRate.diskCentsPerHour)} {t('diskStorage')}</span>
                )}
                {uptimeLabel && <span className="text-xs text-slate-400">{t('uptime')} {uptimeLabel}</span>}
              </InfoRow>}
              {serverVersion && (
                <InfoRow label={t('serverVersionTitle')}>
                  <code className="font-mono text-xs text-slate-200" title={serverVersionLabel !== serverVersion ? serverVersion : undefined}>{serverVersionLabel}</code>
                  {serverHasUpdate ? (
                    <StatusChip tone="warn" title={latestServerVersion ?? undefined}>{t('serverVersionUpdateAvailable')}</StatusChip>
                  ) : (
                    <StatusChip tone="good">{t('serverVersionUpToDate')}</StatusChip>
                  )}
                  {serverHasUpdate && isOwnerOrAdmin && (
                    <EditorButton primary busy={isUpdatingServer} onClick={handleUpdateServer} disabled={isUpdatingServer}>
                      {!isUpdatingServer && <ArrowUpCircle className="h-3.5 w-3.5" />}
                      {isUpdatingServer ? t('updatingServer') : t('updateServer')}
                    </EditorButton>
                  )}
                </InfoRow>
              )}
              {machineId && (
                <InfoRow label={t('machineId')}>
                  <code className="select-all font-mono text-xs text-slate-200">{machineId}</code>
                  <CopyButton value={machineId} label={t('copy')} />
                </InfoRow>
              )}
              {!isOwnerOrAdmin && (
                <InfoRow label={t('tier')}>{getTierLabel(currentTier || 'shared-4x-4gb', currentProvider, t)}</InfoRow>
              )}
              <MachineOpBusyHint busyOpKey={busyOpKey} structuralOpInProgress={structuralOpInProgress} />
              <Said error={updateServerError ?? restartMachineError ?? rebuildMachineError} ok={updateServerSuccess ?? restartMachineSuccess} />

              {/* Rebuild: rare and heavy — a quiet link, confirmed in place. */}
              {isOwnerOrAdmin && (
                <div className="border-t border-slate-700/70 pt-3">
                  {showRebuildConfirm ? (
                    <ConfirmBar
                      label={t('rebuildMachine')}
                      action={rebuildingMachine ? t('rebuilding') : t('confirmRebuild')}
                      danger
                      busy={rebuildingMachine}
                      confirmDisabled={structuralOpInProgress}
                      error={null}
                      onCancel={() => setShowRebuildConfirm(false)}
                      onConfirm={handleRebuildMachine}
                    >
                      {t('rebuildWarning')}
                    </ConfirmBar>
                  ) : (
                    <LinkButton danger onClick={() => setShowRebuildConfirm(true)} disabled={rebuildingMachine || structuralOpInProgress} className="-ml-2">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      {t('rebuildMachine')}
                    </LinkButton>
                  )}
                </div>
              )}
            </SettingsSection>

            {/* SSH Access (Hetzner servers with root password, owner only) */}
            {serverIp && rootPassword && currentProvider === 'hetzner' && (
              <SettingsSection title={t('sshAccess')}>
                <InfoRow label={t('command')}>
                  <code className="select-all font-mono text-xs text-slate-200">ssh root@{serverIp}</code>
                  <CopyButton value={`ssh root@${serverIp}`} label={t('copy')} />
                </InfoRow>
                <InfoRow label={t('rootPassword')}>
                  <code className="select-all font-mono text-xs text-slate-200">{showPassword ? rootPassword : '•'.repeat(12)}</code>
                  <LinkButton onClick={() => setShowPassword(!showPassword)}>{showPassword ? t('hide') : t('reveal')}</LinkButton>
                  <CopyButton value={rootPassword} label={t('copy')} />
                  <LinkButton
                    onClick={async () => {
                      setResettingPassword(true);
                      setResetPasswordError(null);
                      try {
                        const result = await window.server?.cloud?.resetRootPassword?.(effectiveServerId) as any;
                        if (result?.success && result.rootPassword) {
                          setRootPassword(result.rootPassword);
                          setShowPassword(true);
                        } else {
                          setResetPasswordError(result?.error || 'Failed to reset password');
                        }
                      } catch (err) {
                        setResetPasswordError(String(err));
                      } finally {
                        setResettingPassword(false);
                      }
                    }}
                    disabled={resettingPassword}
                    title={t('resetPasswordHint')}
                  >
                    {resettingPassword ? t('resetting') : t('resetPassword')}
                  </LinkButton>
                </InfoRow>
                <Said error={resetPasswordError} />
              </SettingsSection>
            )}

            {/* Size (owner/admin only) */}
            {isOwnerOrAdmin && (
              <SettingsSection
                title={t('machineSize')}
              >
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {SELECTABLE_TIERS.map((spec) => {
                    const compositeKey = `${spec.provider}:${spec.tierKey}`;
                    const isCurrent = spec.provider === currentProvider && spec.tierKey === currentTier;
                    const isSelected = selectedTier === compositeKey && !isCurrent;
                    return (
                      <button
                        key={compositeKey}
                        type="button"
                        onClick={() => setSelectedTier(compositeKey)}
                        disabled={changingTier}
                        aria-pressed={isSelected || isCurrent}
                        className={`flex flex-col rounded-lg border p-3 text-left transition-colors ${
                          isCurrent
                            ? 'border-slate-500 bg-slate-700/40'
                            : isSelected
                              ? 'border-blue-300/70 bg-blue-900/30'
                              : 'border-slate-700/70 bg-slate-900/40 hover:border-slate-600'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-slate-100">{spec.ram}</span>
                          {isCurrent && <StatusChip tone="neutral">{t('current')}</StatusChip>}
                          {isSelected && <StatusChip tone="accent">{t('new')}</StatusChip>}
                          {spec.recommended && !isCurrent && !isSelected && <StatusChip tone="info">{t('recommended')}</StatusChip>}
                        </span>
                        <span className="mt-1 text-xs text-slate-400">{spec.cpuKind} {spec.cpus} vCPU · {spec.storage} disk</span>
                        {rateOf(spec.tierKey) && (
                          <span className="mt-2 flex items-baseline justify-between text-xs">
                            <span className="tabular-nums text-slate-200">{formatPrice(rateOf(spec.tierKey)!.runningCentsPerHour)}</span>
                            <span className="tabular-nums text-slate-400">+ {formatDiskMonthly(rateOf(spec.tierKey)!.diskCentsPerHour)} {t('diskStorage')}</span>
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                {selectedTier && selectedTier !== `${currentProvider}:${currentTier}` && (
                  <div className="flex flex-wrap items-center gap-3">
                    <EditorButton
                      primary
                      busy={changingTier || tierValidating}
                      onClick={async () => {
                        if (!effectiveServerId) return;
                        const [, newTierKey] = (selectedTier || '').split(':');
                        setTierValidationError(null);
                        setTierValidating(true);
                        try {
                          // The API states what the change does to the disk; the
                          // confirmation shows that verdict, not a catalog guess.
                          const result = await window.server?.cloud?.validateTierChange?.(effectiveServerId, newTierKey);
                          if (!result?.success) {
                            setTierValidationError(withoutPurchaseWording(result?.error) || t('tierChangeCheckFailed'));
                            return;
                          }
                          setTierDiskPlan(result.disk ?? null);
                          setShowTierConfirm(true);
                        } catch (err) {
                          setTierValidationError(String(err));
                        } finally {
                          setTierValidating(false);
                        }
                      }}
                      disabled={changingTier || tierValidating}
                    >
                      {changingTier ? t('changing') : (() => {
                        const [p, tk] = selectedTier.split(':');
                        const spec = getTierSpec(tk, p);
                        return spec ? t('changeTo', { spec: `${spec.cpuKind} ${spec.cpus}x / ${spec.ram}` }) : t('change');
                      })()}
                    </EditorButton>
                    <LinkButton onClick={() => setSelectedTier(`${currentProvider}:${currentTier || 'shared-4x-4gb'}`)}>{t('cancel')}</LinkButton>
                    <Said error={tierValidationError ?? tierError} />
                  </div>
                )}
              </SettingsSection>
            )}

            {/* Region */}
            <SettingsSection title={t('region')}>
              {cloudRecord ? (
                <FormRow label={t('region')} htmlFor="server-region" note={t('regionChangeDesc')}>
                  <Select
                    id="server-region"
                    value={selectedRegion}
                    onChange={(e) => setSelectedRegion(e.target.value)}
                    disabled={changingRegion}
                    className="w-72"
                  >
                    <option value="">{t('selectRegion')}</option>
                    {REGIONS.filter((r) => r.provider === currentProvider).map((r) => (
                      <option key={r.code} value={r.code} disabled={r.code === currentRegion}>
                        {r.label} ({r.description}){r.code === currentRegion ? ` · ${t('current')}` : ''}
                      </option>
                    ))}
                  </Select>
                  <EditorButton
                    busy={changingRegion}
                    onClick={() => setShowRegionConfirm(true)}
                    disabled={!selectedRegion || selectedRegion === currentRegion || changingRegion}
                  >
                    {changingRegion ? t('changing') : t('changeRegion')}
                  </EditorButton>
                  <Said error={regionError} />
                </FormRow>
              ) : (
                <InfoRow label={t('region')}>{currentRegion ? getRegionLabel(currentRegion, t) : t('local')}</InfoRow>
              )}
            </SettingsSection>

            {/* Auto-suspend */}
            <SettingsSection title={t('autoSuspendTitle')}>
              <BusySwitchRow
                label={t('autoSuspendLabel')}
                hint={autoSuspendEnabled ? t('autoSuspendOnHint') : t('autoSuspendOffHint')}
                on={autoSuspendEnabled}
                busy={savingAutoSuspend}
                onToggle={() => handleSetAutoSuspend(!autoSuspendEnabled)}
              />
              {autoSuspendEnabled && (
                <FormRow label={t('autoSuspendAfter')} htmlFor="auto-suspend-after">
                  <Select
                    id="auto-suspend-after"
                    value={autoSuspendIdleMinutes}
                    onChange={(e) => handleSetAutoSuspend(true, Number(e.target.value))}
                    disabled={savingAutoSuspend}
                    className="w-40"
                  >
                    <option value={5}>5 min</option>
                    <option value={15}>15 min</option>
                    <option value={30}>30 min</option>
                    <option value={60}>1 hour</option>
                    <option value={120}>2 hours</option>
                    <option value={360}>6 hours</option>
                    <option value={720}>12 hours</option>
                    <option value={1440}>24 hours</option>
                  </Select>
                  {savingAutoSuspend && <span className="text-xs text-slate-400">{t('applying')}</span>}
                </FormRow>
              )}
              <Said error={autoSuspendError} />
            </SettingsSection>
          </>
        ),
      )}

      {/* Public ports */}
      {activeSection === 'ports' && page(
        portsLoading ? loadingNotice
        : !isOwnerOrAdmin ? restricted('accessRestrictedPorts')
        : (
          <>
            <SettingsSection title={t('portsActive')} badge={<StatusChip tone="neutral">{portMappings.length} / 5</StatusChip>}>
              {portMappings.length === 0 ? (
                <p className="py-2 text-center text-xs text-slate-400">{t('portsNone')}</p>
              ) : (
                <ul className={`${BLEED} divide-y divide-slate-700/60`}>
                  {portMappings.map((mapping) => (
                    <li key={mapping.id} className="flex items-center gap-3 px-5 py-3 hover:bg-slate-700/30">
                      <div className="min-w-0 flex-1">
                        {portsDomain ? (
                          <a
                            href={`https://${mapping.subdomain}.${portsDomain}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex max-w-full items-center gap-1 truncate font-mono text-xs text-blue-300 hover:text-blue-200"
                          >
                            {mapping.subdomain}.{portsDomain}
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        ) : (
                          <span className="block truncate font-mono text-xs text-slate-300">{mapping.subdomain}</span>
                        )}
                        <p className="mt-0.5 text-xs text-slate-400">
                          {t('portNumber', { port: mapping.port })}{mapping.label ? ` · ${mapping.label}` : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeletePort(mapping.id)}
                        disabled={deletingPortId === mapping.id}
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                        title="Delete port mapping"
                        aria-label="Delete port mapping"
                      >
                        {deletingPortId === mapping.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </SettingsSection>

            {portsOffer && serverPlan ? (
              // Not on the plan: existing ports stay listed (and removable); no new ones.
              <PlanUpgradeRow
                testId="ports-upgrade"
                offer={portsOffer}
                sentence={portsOffer === 'owner' ? tPlan('publicPortsNotOnOwnersPlan') : tPlan('publicPortsNotOnPlan', { plan: serverPlan.planName })}
              />
            ) : (
            <SettingsSection title={t('portsAdd')}>
              <FormRow
                label={t('portsSubdomain')}
                htmlFor="port-subdomain"
                note={subdomainStatus === 'taken' ? undefined : subdomainStatus === 'invalid' && newSubdomain ? undefined : t('portsPropagation')}
              >
                <span className="relative block w-56">
                  <input
                    id="port-subdomain"
                    type="text"
                    value={newSubdomain}
                    onChange={(e) => setNewSubdomain(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                    placeholder="my-app"
                    className={`${inputClass({ mono: true, invalid: subdomainStatus === 'taken' })} pr-9`}
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center">
                    {subdomainStatus === 'checking' && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
                    {subdomainStatus === 'available' && <Check className="h-4 w-4 text-emerald-300" />}
                    {subdomainStatus === 'taken' && <X className="h-4 w-4 text-rose-300" />}
                    {subdomainStatus === 'invalid' && newSubdomain && <AlertTriangle className="h-4 w-4 text-amber-300" />}
                  </span>
                </span>
                {portsDomain && <span className="font-mono text-xs text-slate-400">.{portsDomain}</span>}
                {subdomainStatus === 'taken' && <span className="w-full text-xs text-rose-300">{t('portsTaken')}</span>}
                {subdomainStatus === 'invalid' && newSubdomain && <span className="w-full text-xs text-amber-300">{t('portsInvalid')}</span>}
              </FormRow>
              <FormRow label={t('portsPort')} htmlFor="port-number">
                <input
                  id="port-number"
                  type="number"
                  value={newPort}
                  onChange={(e) => setNewPort(e.target.value)}
                  placeholder="8080"
                  min={1}
                  max={65535}
                  className={`${INPUT} w-32 tabular-nums`}
                />
              </FormRow>
              <FormRow label={t('portsLabel')} htmlFor="port-label" hint={t('optional')}>
                <input
                  id="port-label"
                  type="text"
                  value={newPortLabel}
                  onChange={(e) => setNewPortLabel(e.target.value)}
                  placeholder="My Node.js App"
                  className={`${INPUT} w-72`}
                />
              </FormRow>
              <FormActions>
                <EditorButton
                  primary
                  busy={creatingPort}
                  onClick={handleCreatePort}
                  disabled={creatingPort || !newSubdomain || !newPort || subdomainStatus === 'taken' || subdomainStatus === 'invalid' || subdomainStatus === 'checking'}
                >
                  {creatingPort ? t('creating') : t('portsAddButton')}
                </EditorButton>
                <Said error={portError} />
              </FormActions>
            </SettingsSection>
            )}
          </>
        ),
      )}

      {/* Prompts */}
      {activeSection === 'prompts' && page(
        !isOwnerOrAdmin ? restricted('accessRestrictedPrompts')
        : promptsLoading ? loadingNotice
        : (
          <>
            <section className="rounded-xl border border-slate-700/70 bg-slate-800/50">
              <div className="flex flex-wrap items-center gap-x-4 border-b border-slate-700/70 px-5">
                <SubTabs
                  label={t('sectionPrompts')}
                  value={promptViewMode}
                  onChange={setPromptViewMode}
                  tabs={[
                    { id: 'effective', label: t('promptEffective') },
                    { id: 'base', label: t('promptBase') },
                    {
                      id: 'custom',
                      label: t('promptCustom'),
                      badge: customSystemPrompt ? <span className="ml-1.5 inline-block align-middle"><StatusChip tone="warn">{t('promptActive')}</StatusChip></span> : undefined,
                    },
                  ]}
                />
                <span className="ml-auto text-xs tabular-nums text-slate-400">
                  {t('promptChars', {
                    count: (promptViewMode === 'effective' ? effectivePrompt : promptViewMode === 'base' ? baseSystemPrompt : editingPrompt).length,
                    formatted: (promptViewMode === 'effective' ? effectivePrompt : promptViewMode === 'base' ? baseSystemPrompt : editingPrompt).length.toLocaleString(),
                  })}
                </span>
              </div>
              <p className="border-b border-slate-700/70 px-5 py-2.5 text-xs text-slate-400">
                {promptViewMode === 'effective' ? t('promptEffectiveHint')
                  : promptViewMode === 'base' ? t('promptBaseHint')
                  : customSystemPrompt ? t('promptCustomActiveHint') : t('promptCustomHint')}
              </p>
              {promptViewMode === 'custom' ? (
                <>
                  <textarea
                    value={editingPrompt}
                    onChange={(e) => setEditingPrompt(e.target.value)}
                    aria-label={t('promptCustom')}
                    className="block min-h-[400px] max-h-[600px] w-full resize-y border-0 bg-slate-900/60 p-5 font-mono text-xs leading-relaxed text-slate-200 focus:outline-none focus:ring-0"
                    placeholder={t('promptPlaceholder')}
                    spellCheck={false}
                  />
                  <div className="flex items-center gap-2 border-t border-slate-700/70 px-5 py-3">
                    {customSystemPrompt && (
                      <LinkButton onClick={resetToDefault} disabled={promptsSaving} className="-ml-2">
                        <RotateCcw className="h-3.5 w-3.5" />
                        {t('resetToDefault')}
                      </LinkButton>
                    )}
                    <EditorButton
                      primary
                      busy={promptsSaving}
                      onClick={saveCustomPrompt}
                      disabled={promptsSaving || editingPrompt === (customSystemPrompt || baseSystemPrompt)}
                      className="ml-auto"
                    >
                      {t('promptSave')}
                    </EditorButton>
                  </div>
                </>
              ) : (
                <pre className="max-h-[600px] overflow-y-auto whitespace-pre-wrap break-words p-5 font-mono text-xs leading-relaxed text-slate-300">
                  {promptViewMode === 'effective' ? effectivePrompt : baseSystemPrompt}
                </pre>
              )}
            </section>

            {/* Dynamic parts: appended to every prompt, read-only. */}
            {Object.keys(promptDynamicParts).length > 0 && (
              <SettingsSection title={t('promptDynamicParts')}>
                <p className="text-xs text-slate-400">{t('promptDynamicPartsHint')}</p>
                <div className={`-mx-5 -mb-4 divide-y divide-slate-700/60 border-t border-slate-700/60`}>
                  {Object.entries(promptDynamicParts).map(([key, value]) => (
                    <details key={key} className="group">
                      <summary className="flex cursor-pointer items-center justify-between px-5 py-2.5 text-sm text-slate-300 hover:bg-slate-700/30">
                        <span className="font-mono text-xs">{key}</span>
                        <ChevronDown className="h-3.5 w-3.5 text-slate-400 transition-transform group-open:rotate-180" />
                      </summary>
                      <pre className="max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words bg-slate-900/50 px-5 py-3 font-mono text-xs text-slate-400">
                        {value}
                      </pre>
                    </details>
                  ))}
                </div>
              </SettingsSection>
            )}
          </>
        ),
        { wide: true },
      )}

      {/* Secret variables */}
      {activeSection === 'secrets' && page(<ServerSecretsSection />)}

      {/* Claude accounts — the plans the live sign-in rotates through */}
      {activeSection === 'inference' && page(<InferenceSection />)}

      {/* AI models — the owner's model providers and the role mapping */}
      {activeSection === 'ai-models' && page(<AiModelsSection />, { wide: true })}

      {/* GitHub (Community) — the token this server talks to GitHub with */}
      {IS_COMMUNITY && activeSection === 'github' && page(<GithubCredentialsSection />)}

      {/* Browser — the workspace's team browser (a member's own browser is in Account settings › Browser). */}
      {activeSection === 'browser' && serverFeatures.teamBrowser === true && page(<TeamBrowserSection />)}

      {/* Browser is personal: it lives in Account settings. Old links (and notifications) land there. */}
      {activeSection === 'remote-browser' && effectiveServerId && <Navigate to={buildServerHomePath(effectiveServerId, 'settings/remote-browser')} replace />}

      {/* Usage — this period's spend, by what it paid for */}
      {activeSection === 'usage' && page(<ServerUsageSection serverId={effectiveServerId} />)}

      {/* Storage — what is using the disk, and cleaning it up */}
      {activeSection === 'storage' && page(
        <div className="space-y-5">
          {/* Space first: how full the disk is and the way to grow it — no
              survey to wait for. Cleaning up is the optional path below. */}
          <StorageDiskCard
            serverId={effectiveServerId}
            currentDiskGb={cloudRecord ? currentDiskGb : null}
            onResized={setCurrentDiskGb}
            canResize={isOwnerOrAdmin}
          />
          <ServerStorageSection />
        </div>,
        { wide: true },
      )}

      {/* Logs */}
      {activeSection === 'logs' && page(
        <SettingsSection title={t('logChannelTitle')} badge={logChannelId ? <StatusChip tone="good">{t('on')}</StatusChip> : <StatusChip tone="neutral">{t('off')}</StatusChip>}>
          <FormRow label={t('logChannel')} htmlFor="log-channel" note={t('logChannelHint')}>
            <Select
              id="log-channel"
              value={logChannelId || ''}
              onChange={async (e) => {
                const newId = e.target.value || null;
                const prevId = logChannelId;
                setLogChannelId(newId);
                setLogChannelSaving(true);
                try {
                  const result = await window.server?.serverSettings?.update?.({ logChannelId: newId });
                  if (result && !result.success) {
                    console.error('Failed to save log channel:', result.error);
                    setLogChannelId(prevId);
                  }
                } catch (err) {
                  console.error('Failed to save log channel:', err);
                  setLogChannelId(prevId);
                } finally {
                  setLogChannelSaving(false);
                }
              }}
              className="w-72"
            >
              <option value="">{t('logChannelNone')}</option>
              {chatChannels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  #{ch.name}{ch.projectName ? ` · ${ch.projectName}` : ''}
                </option>
              ))}
            </Select>
            {logChannelSaving && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          </FormRow>
        </SettingsSection>,
      )}

      {/* Members */}
      {activeSection === 'team' && page(
        <MembersTable
          members={members}
          currentUserId={currentUserId}
          isOwnerOrAdmin={isOwnerOrAdmin}
          isLocalDev={isLocalDev}
          currentUser={currentUser}
          loading={membersLoading}
          onRemoveMember={handleRemoveMember}
          onBanMember={handleBanMember}
          onResetTwoFactor={handleResetTwoFactor}
          onInviteClick={() => setShowInviteModal(true)}
          serverId={effectiveServerId || undefined}
        />,
        {
          wide: true,
          aside: isOwnerOrAdmin && (
            <button type="button" onClick={() => setShowInviteModal(true)} className={PRIMARY_BUTTON}>
              <UserPlus className="h-3.5 w-3.5" />
              {t('invitePeople')}
            </button>
          ),
        },
      )}

      {/* Agents — the server's agents (moved here from the project pane).
          Full width AND full height, outside the column: the agent editor's
          Graph tab is a canvas that sizes itself to its container, and
          inside an auto-height column it collapsed to 0px. The agents flow
          paints its own header. */}
      {activeSection === 'agents' && <ServerAgentsSection isAdmin={isOwnerOrAdmin} />}

      {/* Roles */}
      {activeSection === 'roles' && page(
        !isOwnerOrAdmin ? restricted('accessRestrictedRoles') : (
          <div className="flex min-h-[32rem]">
            <RoleManagement members={members} />
          </div>
        ),
        { wide: true },
      )}

      {/* Security */}
      {activeSection === 'security' && page(<ServerSecuritySection serverId={effectiveServerId} />)}

      {/* Database migrations - admin/owner only */}
      {activeSection === 'migrations' && page(<AdminMigrationsPanel />, { wide: true })}

      {/* Tools: every category on one card, its own switch on each row; the
          open row shows its tools. */}
      {activeSection === 'tools' && page(
        !isOwnerOrAdmin && !membersLoading ? restricted('accessRestrictedTools')
        : serverSettingsGate !== 'loaded' ? renderServerSettingsGate()
        : (
          <SettingsSection
            title={t('categories')}
            badge={<StatusChip tone={enabledCount === totalCategories ? 'good' : 'neutral'}>{t('enabledCount', { enabled: enabledCount, total: totalCategories })}</StatusChip>}
            action={enabledCount < totalCategories && (
              <button type="button" onClick={handleEnableAllTools} disabled={savingTools} className="text-sm text-blue-300 hover:text-blue-200 disabled:opacity-50">
                {t('enableAll')}
              </button>
            )}
          >
            <ul className={`${BLEED} divide-y divide-slate-700/60`}>
              {(Object.keys(TOOL_CATEGORIES) as ToolCategory[]).map((categoryKey) => {
                const config = TOOL_CATEGORY_CONFIG[categoryKey];
                const tools = TOOL_CATEGORIES[categoryKey];
                if (!config || tools.length === 0) return null;
                const { label, description, Icon } = config;
                const isEnabled = enabledCategories?.[categoryKey] !== false;
                const isOpen = selectedCategory === categoryKey;
                return (
                  <li key={categoryKey} data-testid={`tool-category-${categoryKey}`}>
                    <div className="flex items-center gap-3 px-5 py-3">
                      <button
                        type="button"
                        onClick={() => setSelectedCategory(isOpen ? null : categoryKey)}
                        aria-expanded={isOpen}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <Icon className="h-4 w-4 shrink-0 text-slate-400" />
                        <span className="min-w-0">
                          <span className="block text-sm text-slate-100">{label}</span>
                          <span className="block truncate text-xs text-slate-400">{description}</span>
                        </span>
                        <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-slate-400">
                          {t('toolCount', { count: tools.length })}
                          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                        </span>
                      </button>
                      <Switch on={isEnabled} label={label} disabled={savingTools} onToggle={() => handleToggleCategory(categoryKey)} />
                    </div>
                    {isOpen && (
                      <div className="space-y-4 bg-slate-900/40 px-5 py-4">
                        <ul className="flex flex-wrap gap-1.5" aria-label={t('toolCount', { count: tools.length })}>
                          {tools.map((toolName) => (
                            <li
                              key={toolName}
                              className={`rounded-md border border-slate-700/70 px-2 py-1 font-mono text-xs ${isEnabled ? 'text-slate-200' : 'text-slate-500'}`}
                            >
                              {toolName}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </SettingsSection>
        ),
      )}


      {/* Machine size: what changes, then confirm. */}
      {showTierConfirm && (() => {
        const curSpec = getTierSpec(currentTier || 'shared-4x-4gb', currentProvider);
        const [newProvider, newTierKey] = (selectedTier || '').split(':');
        const newSpec = getTierSpec(newTierKey, newProvider);
        const changingProvider = newProvider !== currentProvider;
        const host = (p: string) => (p === 'hetzner' ? 'Hetzner' : 'Fly.io');
        const row = (label: string, from: React.ReactNode, to: React.ReactNode) => (
          <div className="grid grid-cols-[4rem_1fr_auto_1fr] items-center gap-2 py-1.5">
            <span className="text-slate-400">{label}</span>
            <span className="tabular-nums text-slate-200">{from}</span>
            <span className="text-slate-500" aria-hidden>&rarr;</span>
            <span className="tabular-nums text-blue-300">{to}</span>
          </div>
        );
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4">
            <div role="dialog" aria-modal="true" aria-labelledby="tier-confirm-title" className="w-full max-w-md rounded-xl border border-slate-700/70 bg-slate-800 p-6 shadow-2xl">
              <h3 id="tier-confirm-title" className="text-[15px] font-semibold text-slate-100">Change Machine Size</h3>
              <div className="mt-4 divide-y divide-slate-700/60 rounded-lg border border-slate-700/70 bg-slate-900/50 px-3 text-sm">
                {changingProvider && row('Host', host(currentProvider), host(newProvider))}
                {row('CPU', `${curSpec?.cpus} vCPU`, `${newSpec?.cpus} vCPU`)}
                {row('RAM', curSpec?.ram, newSpec?.ram)}
                {row('Disk', tierDiskPlan ? `${tierDiskPlan.currentGb} GB` : curSpec?.storage, tierDiskPlan ? `${tierDiskPlan.afterGb} GB` : newSpec?.storage)}
                {curSpec && newSpec && rateOf(curSpec.tierKey) && rateOf(newSpec.tierKey) && row(
                  'Cost',
                  formatPrice(rateOf(curSpec.tierKey)!.runningCentsPerHour),
                  formatPrice(rateOf(newSpec.tierKey)!.runningCentsPerHour),
                )}
              </div>
              <ul className="mt-4 space-y-2 text-xs text-slate-300">
                {changingProvider && (
                  <li>Moves your server from <strong>{host(currentProvider)}</strong> to <strong>{host(newProvider)}</strong>. Your data is kept.</li>
                )}
                {tierDiskPlan && newSpec && !tierDiskPlan.extend && tierDiskPlan.afterGb > parseInt(newSpec.storage) && (
                  <li data-testid="tier-disk-kept">
                    Disks can't shrink, so you keep your <strong>{tierDiskPlan.afterGb} GB</strong> disk. This tier normally includes {newSpec.storage}.
                  </li>
                )}
                <li className="text-amber-200">The server restarts, after a backup snapshot. Takes 1–2 minutes.</li>
              </ul>
              <div className="mt-6 flex justify-end gap-2">
                <EditorButton
                  onClick={() => { setShowTierConfirm(false); setTierDiskPlan(null); setSelectedTier(`${currentProvider}:${currentTier || 'shared-4x-4gb'}`); }}
                >
                  Cancel
                </EditorButton>
                <EditorButton primary onClick={handleChangeTier}>
                  Change to {newSpec?.cpus} vCPU / {newSpec?.ram}
                </EditorButton>
              </div>
            </div>
          </div>
        );
      })()}

      {showRegionConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="region-confirm-title" className="w-full max-w-md rounded-xl border border-slate-700/70 bg-slate-800 p-6 shadow-2xl">
            <h3 id="region-confirm-title" className="text-[15px] font-semibold text-slate-100">Change Server Region</h3>
            <p className="mt-3 text-sm text-slate-300">
              Moves your server to <strong className="text-slate-100">{REGIONS.find(r => r.code === selectedRegion)?.label || selectedRegion}</strong> with all its data.
            </p>
            <p className="mt-1 text-xs text-slate-400">It is offline while it moves — a few minutes, depending on its data.</p>
            <div className="mt-6 flex justify-end gap-2">
              <EditorButton onClick={() => { setShowRegionConfirm(false); setSelectedRegion(currentRegion || ''); }}>Cancel</EditorButton>
              <EditorButton primary onClick={handleChangeRegion}>Migrate Region</EditorButton>
            </div>
          </div>
        </div>
      )}

      {banTarget && (
        <BanModal
          userName={banTarget.name}
          onConfirm={executeBan}
          onCancel={() => setBanTarget(null)}
        />
      )}
    </SettingsShell>
  );
};
