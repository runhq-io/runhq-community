import React, { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Lock,
  Unlock,
  RefreshCw,
  Brain,
  Terminal,
  Server,
  FolderOpen,
  MessageCircle,
  MessageSquare,
  Sliders,
  FileText,
  BookOpen,
  Clock,
  LucideIcon,
  Users,
} from 'lucide-react';
import { PreviewStartupListEditor } from '../components/channel-settings/PreviewStartupListEditor';
import { resolvePreviewStartups } from '../lib/resolvePreviewCommands';
import type { PreviewStartupEntry } from '@runhq/server-protocol';
import { useChannelStore } from '@runhq/ui';
import { useRoleStore } from '@runhq/ui';
import { useConnectionStore, useProjectBaseDir } from '@runhq/ui';
import { PermissionOverrides } from '../components/PermissionOverrides';
import { AgentSprite } from '../components/AgentSprite';
import { SettingsSection } from '../components/settings/SettingsSection';
import { FormRow, SwitchRow, Select, TEXTAREA, inputClass } from '../components/settings/settingsForm';
import { EditorButton, SECONDARY_BUTTON } from '../components/users/crmControls';
import { ConfirmDialog } from '../components/agent/ConfirmDialog';
import { CharacterPicker, OptionCards, ToolCategoriesEditor, type ToolCategory } from '../components/agent/ToolCategoriesEditor';
import { SettingsPage, SettingsRail, SettingsShell, type RailGroup } from './settingsShell';
import type {
  ChatChannel,
  Channel,
  PermissionFlag,
  AgentCharacter,
  TodoVisibility,
} from '@runhq/server-protocol';


const AVAILABLE_CHARACTERS: { id: AgentCharacter; label: string }[] = [
  { id: 'bot', label: 'Bot' },
  { id: 'dog', label: 'Dog' },
  { id: 'fish', label: 'Fish' },
  { id: 'lobster', label: 'Lobster' },
  { id: 'man', label: 'Man' },
  { id: 'witch', label: 'Witch' },
  { id: 'woman', label: 'Woman' },
];

// Permission label keys — resolved via i18n inside the component
const CHANNEL_PERMISSION_KEYS: Partial<Record<PermissionFlag, string>> = {
  view_channel: 'permViewChannel',
  send_messages: 'permSendMessages',
  manage_messages: 'permManageMessages',
  manage_channel: 'permManageChannel',
  mention_everyone: 'permMentionEveryone',
  pin_messages: 'permPinMessages',
};

const TODO_CHANNEL_PERMISSION_KEYS: Partial<Record<PermissionFlag, string>> = {
  view_channel: 'permViewChannel',
  create_todo: 'permCreateTasks',
  comment_todo: 'permCommentOnTasks',
  upvote_todo: 'permUpvoteTasks',
  manage_todos: 'permEditDeleteTasks',
  manage_jobs: 'permAssignAgents',
  manage_channel: 'permEditChannelSettings',
};



type SettingsSectionId = 'general' | 'tools' | 'startup' | 'permissions' | 'agent-summary';

type AgentToolCategory = 'terminal' | 'files' | 'agent_chat' | 'ssh' | 'memory' | 'user' | 'skills' | 'configuration' | 'monitoring' | 'project' | 'operator';

const AGENT_TOOL_CATEGORIES: Record<AgentToolCategory, readonly string[]> = {
  terminal: ['terminal_run'],
  files: ['write_file', 'read_file', 'list_files', 'delete_file', 'find_files', 'search_files'],
  agent_chat: ['chat_send_message', 'chat_read_messages'],
  ssh: ['ssh_connect', 'ssh_run', 'ssh_disconnect'],
  memory: ['remember', 'forget'],
  user: ['ask_user', 'ask_choice', 'task_complete'],
  skills: ['skill_list', 'skill_read', 'skill_write', 'skill_search'],
  configuration: ['update_config'],
  monitoring: [],
  project: ['read_project_file', 'list_project_files', 'write_project_file', 'append_to_project_file'],
  operator: [
    'propose_workers', 'spawn_worker', 'list_workers', 'get_worker_status',
    'message_worker', 'standup', 'read_worker_files', 'find_project_files', 'search_project',
  ],
};

const AGENT_TOOL_CATEGORY_CONFIG: Record<AgentToolCategory, {
  label: string;
  description: string;
  Icon: LucideIcon;
  canOpenOnStartup: boolean;
  interactive: boolean;
}> = {
  terminal: { label: 'Terminal', description: 'Command execution and shell access', Icon: Terminal, canOpenOnStartup: true, interactive: true },
  files: { label: 'Files', description: 'File manager and editor', Icon: FolderOpen, canOpenOnStartup: true, interactive: true },
  // canOpenOnStartup false: the agent chat pane was removed from the job UI.
  agent_chat: { label: 'Agent Chat', description: 'Chat messaging and conversations', Icon: MessageSquare, canOpenOnStartup: false, interactive: true },
  ssh: { label: 'SSH', description: 'Remote server access', Icon: Server, canOpenOnStartup: false, interactive: true },
  memory: { label: 'Memory', description: 'Persistent context across conversations', Icon: Brain, canOpenOnStartup: false, interactive: false },
  user: { label: 'User Interaction', description: 'Ask user for help, complete tasks', Icon: MessageCircle, canOpenOnStartup: false, interactive: false },
  skills: { label: 'Skills', description: 'Reusable agent skills and workflows', Icon: BookOpen, canOpenOnStartup: false, interactive: false },
  configuration: { label: 'Configuration', description: 'Agent settings and behavior', Icon: Sliders, canOpenOnStartup: false, interactive: false },
  monitoring: { label: 'Monitoring', description: 'Periodic checks and triggers', Icon: Clock, canOpenOnStartup: false, interactive: false },
  project: { label: 'Project Files', description: 'Shared project folder access', Icon: FileText, canOpenOnStartup: false, interactive: false },
  operator: { label: 'Operator', description: 'Multi-agent coordination and worker management', Icon: Users, canOpenOnStartup: false, interactive: false },
};

/** Every category with tools, Interactive first — the order the editor lists them in. */
const CH_TOOL_CATEGORIES: ToolCategory<AgentToolCategory>[] = (Object.keys(AGENT_TOOL_CATEGORIES) as AgentToolCategory[])
  .filter((k) => AGENT_TOOL_CATEGORIES[k].length > 0)
  .sort((a, b) => Number(AGENT_TOOL_CATEGORY_CONFIG[b].interactive) - Number(AGENT_TOOL_CATEGORY_CONFIG[a].interactive))
  .map((id) => ({ ...AGENT_TOOL_CATEGORY_CONFIG[id], id, tools: AGENT_TOOL_CATEGORIES[id] }));

const DEFAULT_MODEL = 'claude-sonnet-4-6';

interface ChannelSettingsPageProps {
  channel: ChatChannel | Channel;
  onBack?: () => void;
}

export const ChannelSettingsPage: React.FC<ChannelSettingsPageProps> = ({ channel, onBack }) => {
  const { t } = useTranslation('channels');
  const updateChannel = useChannelStore((state) => state.updateChannel);
  const deleteChannel = useChannelStore((state) => state.deleteChannel);
  const refreshChannel = useChannelStore((state) => state.refreshChannel);
  const refreshChannelStore = useChannelStore((state) => state.refreshChannel);
  const toggleChannelPrivate = useRoleStore((state) => state.toggleChannelPrivate);
  const serverUrl = useConnectionStore((state) => state.serverUrl);
  const projectBaseDir = useProjectBaseDir();

  const serverIp = useMemo(() => {
    if (!serverUrl) return null;
    try {
      return new URL(serverUrl).hostname;
    } catch { return null; }
  }, [serverUrl]);

  // Resolve permission labels via i18n
  const channelPermissions = useMemo<Partial<Record<PermissionFlag, string>>>(() => {
    const result: Partial<Record<PermissionFlag, string>> = {};
    for (const [flag, key] of Object.entries(CHANNEL_PERMISSION_KEYS)) {
      result[flag as PermissionFlag] = t(key);
    }
    return result;
  }, [t]);

  const todoChannelPermissions = useMemo<Partial<Record<PermissionFlag, string>>>(() => {
    const result: Partial<Record<PermissionFlag, string>> = {};
    for (const [flag, key] of Object.entries(TODO_CHANNEL_PERMISSION_KEYS)) {
      result[flag as PermissionFlag] = t(key);
    }
    return result;
  }, [t]);

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('general');
  const [name, setName] = useState(channel.name);
  const [description, setDescription] = useState(channel.description || '');

  const hasAgentFeature = channel.enabledFeatures?.includes('agent') || false;
  const agentConfig = (channel as Channel).agentConfig;
  const isTodoChannel = (channel as Channel).type === 'todo';
  const todoConfig = (channel as Channel).todoConfig ?? null;

  // Agent-specific state
  const [character, setCharacter] = useState<AgentCharacter>(agentConfig?.character || 'bot');
  const [systemPrompt, setSystemPrompt] = useState(agentConfig?.systemPrompt || '');
  const [model, setModel] = useState(agentConfig?.model || 'claude-sonnet-4-6');
  const [startingFolder, setStartingFolder] = useState(agentConfig?.startingFolder || projectBaseDir);
  const [startingCommand, setStartingCommand] = useState(agentConfig?.startingCommand || '');
  const [startupTools, setStartupTools] = useState<string[]>(agentConfig?.startupTools || ['terminal']);
  const [rawSystemPrompt, setRawSystemPrompt] = useState(agentConfig?.rawSystemPrompt || false);
  const [previewStartups, setPreviewStartups] = useState<PreviewStartupEntry[]>(
    () => resolvePreviewStartups(channel as Channel),
  );
  const [previewSetupCommand, setPreviewSetupCommand] = useState(agentConfig?.previewSetupCommand || '');
  const [previewCopyGlobs, setPreviewCopyGlobs] = useState((agentConfig?.previewCopyGlobs || []).join(', '));
  const [selectedToolCategory, setSelectedToolCategory] = useState<AgentToolCategory>('terminal');
  // Todo-channel-only: default visibility applied to newly created tickets in this channel.
  // When `todoConfig.defaultVisibility` is unset, we surface 'private' in the UI (matches the server fallback).
  const [defaultTodoVisibility, setDefaultTodoVisibility] = useState<TodoVisibility>(todoConfig?.defaultVisibility ?? 'private');

  const rail = useMemo<RailGroup<SettingsSectionId>[]>(() => {
    const channelType = (channel as any).type || 'chat';
    // Show the Startup (preview commands + URL) section for any channel that is
    // preview-capable: typed browser channels, or chat channels that explicitly
    // opt in via the 'preview' feature flag. We deliberately do NOT key off
    // channel.name or channel.previewUrl here — both produced false positives
    // for unrelated channels in the past.
    const isBrowserChannel = channelType === 'browser' || !!channel.enabledFeatures?.includes('preview');
    const items: { id: SettingsSectionId; label: string }[] = [
      { id: 'general', label: t('sectionGeneral') },
      ...(hasAgentFeature ? [{ id: 'tools' as const, label: t('sectionTools') }] : []),
      ...(isBrowserChannel ? [{ id: 'startup' as const, label: t('sectionStartup') }] : []),
      ...(hasAgentFeature ? [{ id: 'agent-summary' as const, label: t('csSectionSummary') }] : []),
      { id: 'permissions', label: t('sectionPermissions') },
    ];
    return [{ label: t('csRailGroup'), items }];
  }, [hasAgentFeature, channel, t]);

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setName(channel.name);
    setDescription(channel.description || '');
    setDefaultTodoVisibility((channel as Channel).todoConfig?.defaultVisibility ?? 'private');
    const cfg = (channel as Channel).agentConfig;
    if (cfg) {
      setCharacter(cfg.character || 'bot');
      setSystemPrompt(cfg.systemPrompt || '');
      setModel(cfg.model || 'claude-sonnet-4-6');
      setStartingFolder(cfg.startingFolder || projectBaseDir);
      setStartingCommand(cfg.startingCommand || '');
      setStartupTools(cfg.startupTools || ['terminal']);
      setRawSystemPrompt(cfg.rawSystemPrompt || false);
    }
    setPreviewStartups(resolvePreviewStartups(channel as Channel));
    setPreviewSetupCommand((channel as Channel).agentConfig?.previewSetupCommand || '');
    setPreviewCopyGlobs(((channel as Channel).agentConfig?.previewCopyGlobs || []).join(', '));
  }, [channel.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // The hydrated channel carries no system prompt (the lean init leaves the
  // prompts out — they were 368 KB ×3 on a large workspace, read only
  // here). Fetch the full channel on open and seed the draft once it lands;
  // the prompt field stays read-only until then so a save can never blank it.
  const promptLoaded = !hasAgentFeature || !agentConfig || agentConfig.systemPrompt !== undefined;
  useEffect(() => {
    if (promptLoaded) return;
    let cancelled = false;
    window.server.channels.get(channel.id).then((full: Channel | null) => {
      if (cancelled || !full?.agentConfig) return;
      refreshChannel(channel.id, { agentConfig: full.agentConfig });
      setSystemPrompt(full.agentConfig.systemPrompt || '');
    }).catch((err: unknown) => console.error('[ChannelSettings] Failed to load agent config:', err));
    return () => { cancelled = true; };
  }, [channel.id, promptLoaded, refreshChannel]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onBack && !confirmingDelete) onBack();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onBack, confirmingDelete]);

  const hasChanges =
    name !== channel.name ||
    description !== (channel.description || '') ||
    (isTodoChannel && defaultTodoVisibility !== (todoConfig?.defaultVisibility ?? 'private')) ||
    (hasAgentFeature && (
      character !== (agentConfig?.character || 'bot') ||
      systemPrompt !== (agentConfig?.systemPrompt || '') ||
      model !== (agentConfig?.model || 'claude-sonnet-4-6') ||
      startingFolder !== (agentConfig?.startingFolder || projectBaseDir) ||
      startingCommand !== (agentConfig?.startingCommand || '') ||
      JSON.stringify(startupTools) !== JSON.stringify(agentConfig?.startupTools || ['terminal']) ||
      rawSystemPrompt !== (agentConfig?.rawSystemPrompt || false)
    )) ||
    JSON.stringify(previewStartups) !== JSON.stringify(resolvePreviewStartups(channel as Channel)) ||
    previewSetupCommand !== (agentConfig?.previewSetupCommand || '') ||
    previewCopyGlobs !== ((agentConfig?.previewCopyGlobs || []).join(', '));

  const handleSave = async () => {
    // An update replaces agentConfig whole; saving before the full one is
    // loaded would write the lean copy back and wipe the system prompt.
    if (!promptLoaded) return;
    setSaving(true);
    setSaveError(null);
    try {
      const trimmedName = name.trim();
      const trimmedDescription = description.trim();
      const trimmedSystemPrompt = systemPrompt.trim();
      const trimmedStartingFolder = startingFolder.trim();
      const trimmedStartingCommand = startingCommand.trim();

      // Clean and normalize the unified list.
      const cleanedStartups: PreviewStartupEntry[] = previewStartups
        .map((e) => {
          const trimmedEntryName = e.name?.trim() ? e.name.trim() : undefined;
          if (e.type === 'browser') {
            return { id: e.id, type: 'browser', name: trimmedEntryName, url: e.url.trim() } as PreviewStartupEntry;
          }
          return { id: e.id, type: 'terminal', name: trimmedEntryName, command: e.command } as PreviewStartupEntry;
        })
        .filter((e) =>
          (e.type === 'browser' && e.url !== '') ||
          (e.type === 'terminal' && e.command.trim() !== ''),
        );

      // Mirror legacy fields so server-side paths in agents.ts/jobs.ts keep working.
      const browserEntries = cleanedStartups.filter(
        (e): e is Extract<PreviewStartupEntry, { type: 'browser' }> => e.type === 'browser',
      );
      const terminalEntries = cleanedStartups.filter(
        (e): e is Extract<PreviewStartupEntry, { type: 'terminal' }> => e.type === 'terminal',
      );
      const mirrorPreviewUrl = browserEntries[0]?.url ?? null;
      const mirrorPreviewStartCommands = terminalEntries.length > 0
        ? terminalEntries.map((e) => ({
            id: e.id,
            ...(e.name ? { name: e.name } : {}),
            command: e.command,
          }))
        : null;

      const updates: any = {
        name: trimmedName,
        description: trimmedDescription || null,
        previewUrl: mirrorPreviewUrl,
      };
      if (isTodoChannel) {
        updates.todoConfig = {
          ...(todoConfig || {}),
          defaultVisibility: defaultTodoVisibility,
        };
      }
      if (hasAgentFeature) {
        updates.agentConfig = {
          ...(agentConfig || {}),
          character,
          systemPrompt: trimmedSystemPrompt || null,
          model,
          startingFolder: trimmedStartingFolder || null,
          startingCommand: trimmedStartingCommand || null,
          startupTools: startupTools.length > 0 ? startupTools : null,
          rawSystemPrompt,
          previewStartups: cleanedStartups.length > 0 ? cleanedStartups : null,
          previewStartCommand: null,
          previewStartCommands: mirrorPreviewStartCommands,
          previewSetupCommand: previewSetupCommand.trim() || null,
          previewCopyGlobs: (() => {
            const globs = previewCopyGlobs.split(',').map((s) => s.trim()).filter(Boolean);
            return globs.length > 0 ? globs : null;
          })(),
        };
      } else if (cleanedStartups.length > 0 || agentConfig?.previewStartCommand || agentConfig?.previewStartCommands) {
        updates.agentConfig = {
          ...(agentConfig || {}),
          previewStartups: cleanedStartups.length > 0 ? cleanedStartups : null,
          previewStartCommand: null,
          previewStartCommands: mirrorPreviewStartCommands,
          previewSetupCommand: previewSetupCommand.trim() || null,
          previewCopyGlobs: (() => {
            const globs = previewCopyGlobs.split(',').map((s) => s.trim()).filter(Boolean);
            return globs.length > 0 ? globs : null;
          })(),
        };
      }
      const success = await updateChannel(channel.id, updates);
      if (success) {
        // Keep local form state aligned with the normalized values we just
        // persisted so the page does not stay "dirty" on same-channel saves.
        setName(trimmedName);
        setDescription(trimmedDescription);
        setPreviewStartups(cleanedStartups);
        setPreviewSetupCommand(previewSetupCommand.trim());
        setPreviewCopyGlobs(
          (() => {
            const globs = previewCopyGlobs.split(',').map((s) => s.trim()).filter(Boolean);
            return globs.join(', ');
          })(),
        );
        if (hasAgentFeature) {
          setSystemPrompt(trimmedSystemPrompt);
          setStartingFolder(trimmedStartingFolder);
          setStartingCommand(trimmedStartingCommand);
        }
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      } else {
        setSaveError(t('failedToSave'));
      }
    } catch (error) {
      console.error('Failed to save channel settings:', error);
      setSaveError(error instanceof Error ? error.message : t('failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteChannel(channel.id);
      setConfirmingDelete(false);
      if (onBack) onBack();
    } catch (error) {
      console.error('Failed to delete channel:', error);
      setDeleteError(error instanceof Error && error.message ? error.message : t('failedToSave'));
    } finally {
      setDeleting(false);
    }
  };

  /** Every field back to what the channel holds. */
  const resetFields = () => {
    setName(channel.name);
    setDescription(channel.description || '');
    setDefaultTodoVisibility(todoConfig?.defaultVisibility ?? 'private');
    setPreviewStartups(resolvePreviewStartups(channel as Channel));
    setPreviewSetupCommand(agentConfig?.previewSetupCommand || '');
    setPreviewCopyGlobs((agentConfig?.previewCopyGlobs || []).join(', '));
    if (hasAgentFeature) {
      setCharacter(agentConfig?.character || 'bot');
      setSystemPrompt(agentConfig?.systemPrompt || '');
      setModel(agentConfig?.model || DEFAULT_MODEL);
      setStartingFolder(agentConfig?.startingFolder || projectBaseDir);
      setStartingCommand(agentConfig?.startingCommand || '');
      setStartupTools(agentConfig?.startupTools || ['terminal']);
      setRawSystemPrompt(agentConfig?.rawSystemPrompt || false);
    }
    setSaveError(null);
  };

  const handleTogglePrivate = async () => {
    const newPrivate = !channel.isPrivate;
    const success = await toggleChannelPrivate(channel.id, newPrivate);
    if (success) {
      refreshChannelStore(channel.id, { isPrivate: newPrivate } as any);
    }
  };

  const renderGeneral = () => (
    <SettingsPage title={t('sectionGeneral')} purpose={hasAgentFeature ? t('csGeneralPurposeAgent') : t('csGeneralPurpose')}>
      <SettingsSection title={t('csProfile')}>
        <FormRow label={hasAgentFeature ? t('csAgentName') : t('csName')} htmlFor="channel-name">
          <input
            id="channel-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
            maxLength={32}
            className={`${inputClass({ mono: !hasAgentFeature })} sm:w-64`}
            placeholder={t('namePlaceholder')}
          />
        </FormRow>
        <FormRow label={t('description')} htmlFor="channel-description">
          <input
            id="channel-description"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('descriptionPlaceholder')}
            className={inputClass()}
          />
        </FormRow>
        {isTodoChannel && (
          <FormRow label={t('csTicketVisibility')} labelId="channel-ticket-visibility" hint={t('csTicketVisibilityHint')}>
            <OptionCards
              labelledBy="channel-ticket-visibility"
              options={[
                { id: 'public', label: t('visibilityPublic'), desc: t('visibilityPublicDesc'), Icon: Unlock },
                { id: 'private', label: t('visibilityPrivate'), desc: t('visibilityPrivateDesc'), Icon: Lock },
              ]}
              value={defaultTodoVisibility}
              onChange={setDefaultTodoVisibility}
            />
          </FormRow>
        )}
        {hasAgentFeature && (
          <FormRow label={t('character')} labelId="channel-character">
            <CharacterPicker
              labelledBy="channel-character"
              characters={AVAILABLE_CHARACTERS}
              value={character}
              onChange={setCharacter}
              renderSprite={(id, hovered) => <AgentSprite status={hovered ? 'working' : 'standby'} character={id} size={28} />}
            />
          </FormRow>
        )}
      </SettingsSection>

      {hasAgentFeature && (
        <SettingsSection title={t('csAgent')}>
          <FormRow label={t('model')} htmlFor="channel-model">
            <Select id="channel-model" value={model} onChange={(e) => setModel(e.target.value)} className="sm:w-64">
              <option value="claude-sonnet-4-6">Claude Sonnet 4.6</option>
              <option value="claude-opus-4-6">Claude Opus 4.6</option>
              <option value="claude-haiku-4-5-20251001">Claude Haiku 4.5</option>
            </Select>
          </FormRow>
          <FormRow label={t('csSystemPrompt')} htmlFor="channel-system-prompt" stack>
            <textarea
              id="channel-system-prompt"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              rows={8}
              disabled={!promptLoaded}
              placeholder={promptLoaded ? t('csSystemPromptPlaceholder') : '…'}
              className={`${TEXTAREA} w-full resize-y font-mono text-xs leading-relaxed`}
            />
          </FormRow>
          <SwitchRow
            label={t('csRawPrompt')}
            hint={t('csRawPromptHint')}
            on={rawSystemPrompt}
            onToggle={setRawSystemPrompt}
          />
        </SettingsSection>
      )}

      <SettingsSection title={t('csDeleteChannel')}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-slate-400">{t('csDeleteChannelDesc')}</p>
          <button
            type="button"
            onClick={() => { setDeleteError(null); setConfirmingDelete(true); }}
            disabled={deleting}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-rose-400/50 px-3.5 text-xs font-medium text-rose-300 transition-colors enabled:hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t('csDeleteChannel')}
          </button>
        </div>
      </SettingsSection>
    </SettingsPage>
  );

  const renderTools = () => (
    <SettingsPage title={t('sectionTools')} purpose={t('csToolsPurpose')} wide>
      <ToolCategoriesEditor
        categories={CH_TOOL_CATEGORIES}
        selected={selectedToolCategory}
        onSelect={setSelectedToolCategory}
        openOnStart={startupTools}
        onToggleOpenOnStart={(id) =>
          setStartupTools((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
        }
        labels={{
          list: t('sectionTools'),
          interactive: t('interactive'),
          background: t('csBackground'),
          openOnStartFor: (tool) => t('csOpenOnStartFor', { tool }),
          toolsCount: (count) => t('csToolsCount', { count }),
        }}
      >
        {selectedToolCategory === 'terminal' && (
          <>
            <FormRow label={t('csStartingFolder')} htmlFor="channel-starting-folder" note={t('csStartingFolderHelp')}>
              <input
                id="channel-starting-folder"
                type="text"
                value={startingFolder}
                onChange={(e) => setStartingFolder(e.target.value)}
                placeholder={projectBaseDir}
                className={inputClass({ mono: true })}
              />
            </FormRow>
            <FormRow label={t('csStartingCommand')} htmlFor="channel-starting-command" note={t('csStartingCommandHelp')}>
              <input
                id="channel-starting-command"
                type="text"
                value={startingCommand}
                onChange={(e) => setStartingCommand(e.target.value)}
                placeholder={t('startingCommandPlaceholder')}
                className={inputClass({ mono: true })}
              />
            </FormRow>
          </>
        )}
      </ToolCategoriesEditor>
    </SettingsPage>
  );

  const renderStartup = () => (
    <SettingsPage title={t('sectionStartup')} purpose={t('csStartupPurpose')}>
      <SettingsSection title={t('csStartupTabs')}>
        <PreviewStartupListEditor value={previewStartups} onChange={setPreviewStartups} />
        {serverIp && <p className="text-xs text-slate-400">{t('startupSectionServerIp', { ip: serverIp })}</p>}
      </SettingsSection>
      <SettingsSection title={t('csPrPreviews')}>
        <FormRow label={t('csSetupCommand')} htmlFor="channel-preview-setup" note={t('csSetupCommandHelp')}>
          <input
            id="channel-preview-setup"
            type="text"
            value={previewSetupCommand}
            onChange={(e) => setPreviewSetupCommand(e.target.value)}
            placeholder="pnpm install"
            className={inputClass({ mono: true })}
          />
        </FormRow>
        <FormRow label={t('csEnvFiles')} htmlFor="channel-preview-globs" note={t('csEnvFilesHelp')}>
          <input
            id="channel-preview-globs"
            type="text"
            value={previewCopyGlobs}
            onChange={(e) => setPreviewCopyGlobs(e.target.value)}
            placeholder=".env*"
            className={inputClass({ mono: true })}
          />
        </FormRow>
      </SettingsSection>
    </SettingsPage>
  );

  const renderPermissions = () => (
    <SettingsPage title={t('sectionPermissions')} purpose={hasAgentFeature ? t('csPermissionsPurposeAgent') : t('csPermissionsPurpose')}>
      {!hasAgentFeature && (
        <SettingsSection title={t('csVisibility')}>
          <SwitchRow
            label={t('csPrivate')}
            hint={channel.isPrivate ? t('csPrivateOn') : t('csPrivateOff')}
            on={!!channel.isPrivate}
            onToggle={() => { void handleTogglePrivate(); }}
          />
        </SettingsSection>
      )}
      <PermissionOverrides entityType="channel" entityId={channel.id} permissions={isTodoChannel ? todoChannelPermissions : channelPermissions} />
    </SettingsPage>
  );

  const renderSummary = () => {
    const summary = (channel as Channel).agentRuntime?.summary;
    return (
      <SettingsPage title={t('csSectionSummary')} purpose={t('csSummaryPurpose')}>
        <SettingsSection
          title={t('csSummary')}
          action={
            <button
              type="button"
              onClick={async () => {
                try {
                  // Trigger summary regeneration via the channel update which will call AgentSummaryService
                  await updateChannel(channel.id, { _regenerateSummary: true } as any);
                } catch {}
              }}
              className={SECONDARY_BUTTON}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('csRegenerate')}
            </button>
          }
        >
          {summary ? (
            <p className="whitespace-pre-wrap text-sm text-slate-300">{summary}</p>
          ) : (
            <p className="text-sm text-slate-400">{t('csNoSummary')}</p>
          )}
        </SettingsSection>
      </SettingsPage>
    );
  };

  const showFooter = hasChanges || saved || !!saveError;

  return (
    <SettingsShell
      testId="channel-settings"
      rail={
        <SettingsRail
          title={channel.name}
          subtitle={hasAgentFeature ? t('csAgentSettings') : t('csChannelSettings')}
          label={t('csChannelSettings')}
          groups={rail}
          active={activeSection}
          onSelect={setActiveSection}
          onBack={onBack}
          backLabel={t('csBack')}
        />
      }
    >
      <div className="flex min-h-full flex-col">
        <div className="flex-1">
          {activeSection === 'general' && renderGeneral()}
          {activeSection === 'tools' && renderTools()}
          {activeSection === 'startup' && renderStartup()}
          {activeSection === 'agent-summary' && renderSummary()}
          {activeSection === 'permissions' && renderPermissions()}
        </div>

        {showFooter && (
          <div className="sticky bottom-0 z-10 border-t border-slate-700/70 bg-slate-900/95 px-5 py-3 backdrop-blur lg:px-10">
            <div className="flex flex-wrap items-center gap-3">
              {saveError ? (
                <p className="min-w-0 flex-1 text-xs text-rose-300" role="alert">{saveError}</p>
              ) : (
                <p className={`min-w-0 flex-1 text-xs ${saved ? 'text-emerald-300' : 'text-slate-400'}`} role="status">
                  {saved ? t('csSaved') : t('csUnsaved')}
                </p>
              )}
              {!saved && (
                <>
                  <EditorButton onClick={resetFields} disabled={saving}>{t('reset')}</EditorButton>
                  <EditorButton primary busy={saving} onClick={handleSave} disabled={saving || !promptLoaded}>
                    {saving ? t('csSaving') : t('csSave')}
                  </EditorButton>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {confirmingDelete && (
        <ConfirmDialog
          title={t('csDeleteNamed', { name: channel.name })}
          confirmLabel={deleting ? t('csDeleting') : t('csDelete')}
          cancelLabel={t('csCancel')}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={handleDelete}
        >
          {t('csDeleteBody')}
        </ConfirmDialog>
      )}
    </SettingsShell>
  );
};
