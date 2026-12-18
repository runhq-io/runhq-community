import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Terminal,
  Server,
  FolderOpen,
  MessageCircle,
  MessageSquare,
  Sliders,
  BookOpen,
  Clock,
  LucideIcon,
  ClipboardList,
  Brain,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  useAgentEntityStore,
  AGENT_CHARACTER_IDS as CHARACTER_IDS,
  AGENT_CHARACTER_LABEL_KEYS as CHARACTER_LABEL_KEYS,
  AGENT_TOOL_CATEGORIES,
  AGENT_TOOL_CATEGORY_META,
  AGENT_TEMPLATE_VARIABLES as TEMPLATE_VARIABLES,
  AGENT_COMMAND_PRESETS as COMMAND_PRESETS,
  AGENT_MCP_PRESETS,
  type AgentToolCategory,
} from '@runhq/ui';
import { PermissionOverrides } from '../components/PermissionOverrides';
import { AgentSprite } from '../components/AgentSprite';
import { SettingsSection } from '../components/settings/SettingsSection';
import { FormRow, INPUT, Select, SwitchRow, TEXTAREA, inputClass } from '../components/settings/settingsForm';
import { EditorButton } from '../components/users/crmControls';
import { CharacterPicker, ToolCategoriesEditor, type ToolCategory } from '../components/agent/ToolCategoriesEditor';
import { ConfirmDialog } from '../components/agent/ConfirmDialog';
import { SettingsPage, SettingsRail, SettingsShell, type RailGroup } from './settingsShell';
import type { AgentEntity, AgentCharacter, PermissionFlag } from '@runhq/server-protocol';

// Permissions labels resolved inside the component via t()

// Icons stay web-only; behavior data comes from AGENT_TOOL_CATEGORY_META.
const AGENT_TOOL_ICONS: Record<AgentToolCategory, LucideIcon> = {
  terminal: Terminal,
  files: FolderOpen,
  agent_chat: MessageSquare,
  ssh: Server,
  memory: Brain,
  tasks: ClipboardList,
  user: MessageCircle,
  skills: BookOpen,
  configuration: Sliders,
  monitoring: Clock,
};

const INTERACTIVE_TOOLS = (Object.keys(AGENT_TOOL_CATEGORIES) as AgentToolCategory[]).filter(k => AGENT_TOOL_CATEGORY_META[k].interactive && AGENT_TOOL_CATEGORIES[k].length > 0);
const NON_INTERACTIVE_TOOLS = (Object.keys(AGENT_TOOL_CATEGORIES) as AgentToolCategory[]).filter(k => !AGENT_TOOL_CATEGORY_META[k].interactive && AGENT_TOOL_CATEGORIES[k].length > 0);

type SettingsSectionId = 'general' | 'tools' | 'integrations' | 'permissions';

const RAIL: readonly RailGroup<SettingsSectionId>[] = [
  {
    label: 'Agent',
    items: [
      { id: 'general', label: 'General' },
      { id: 'tools', label: 'Tools' },
      { id: 'integrations', label: 'MCP servers' },
      { id: 'permissions', label: 'Permissions' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Terminal-specific settings (starting command + job start command)
// ---------------------------------------------------------------------------

// Placeholder contains {{}} which conflicts with i18next interpolation syntax,
// so it is defined as a plain string here.
const JOB_START_COMMAND_PLACEHOLDER =
  'e.g. claude {{ALL_TASK_DETAILS}} --dangerously-skip-permissions --name task:{{TASK_ID}}';


const TemplateVarTag: React.FC<{ name: string; description: string }> = ({ name, description }) => (
  <span
    title={description}
    className="inline-flex cursor-default items-center rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] text-slate-300"
  >
    {name}
  </span>
);

const TerminalSettings: React.FC<{
  startingCommand: string;
  onStartingCommandChange: (v: string) => void;
  jobStartCommand: string;
  onJobStartCommandChange: (v: string) => void;
  t: (key: string) => string;
}> = ({ startingCommand, onStartingCommandChange, jobStartCommand, onJobStartCommandChange, t }) => (
  <>
    <FormRow label={t('startingCommand')} htmlFor="agent-starting-command" note={t('startingCommandDesc')}>
      <input
        id="agent-starting-command"
        type="text"
        value={startingCommand}
        onChange={(e) => onStartingCommandChange(e.target.value)}
        placeholder={t('startingCommandPlaceholder')}
        className={inputClass({ mono: true })}
      />
    </FormRow>
    <FormRow
      label={t('jobStartCommand')}
      htmlFor="agent-job-start-command"
      stack
      help={
        <>
          For Claude Code, prefix the task ID in <code>--name</code> (<code>task:{'{{TASK_ID}}'}</code>): a bare ID
          reads as a session ID to <code>claude --resume</code>.
        </>
      }
    >
      <textarea
        id="agent-job-start-command"
        value={jobStartCommand}
        onChange={(e) => onJobStartCommandChange(e.target.value)}
        placeholder={JOB_START_COMMAND_PLACEHOLDER}
        rows={3}
        className={`${TEXTAREA} w-full resize-y font-mono text-xs`}
      />
      <p className="text-xs text-slate-400">{t('jobStartCommandDesc')}</p>
      <div className="flex flex-wrap gap-1.5">
        {TEMPLATE_VARIABLES.map((v) => (
          <TemplateVarTag key={v.name} name={v.name} description={v.description} />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs text-slate-400">{t('presets')}</span>
        {COMMAND_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            onClick={() => onJobStartCommandChange(preset.command)}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-600 px-2.5 text-xs text-slate-200 transition-colors hover:bg-slate-700/60"
          >
            <Terminal className="h-3 w-3 text-slate-400" />
            {preset.label}
          </button>
        ))}
      </div>
    </FormRow>
  </>
);

// ---------------------------------------------------------------------------

interface AgentEntitySettingsPageProps {
  agent: AgentEntity;
  onBack?: () => void;
}

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const mcpTextOf = (agent: AgentEntity): string => {
  const mcpServers = (agent.config as { mcpServers?: unknown } | null | undefined)?.mcpServers;
  return mcpServers ? JSON.stringify(mcpServers, null, 2) : '';
};
const toolsOf = (agent: AgentEntity): string[] => (agent.enabledTools?.length ? agent.enabledTools : ['terminal']);

export const AgentEntitySettingsPage: React.FC<AgentEntitySettingsPageProps> = ({ agent, onBack }) => {
  const { t } = useTranslation('agents');
  const updateEntity = useAgentEntityStore((s) => s.updateEntity);
  const deleteEntity = useAgentEntityStore((s) => s.deleteEntity);

  const AVAILABLE_CHARACTERS = useMemo(() =>
    CHARACTER_IDS.map((id) => ({ id, label: t(CHARACTER_LABEL_KEYS[id]) })),
  [t]);

  const AGENT_PERMISSIONS: Partial<Record<PermissionFlag, string>> = useMemo(() => ({
    view_agent: t('permViewAgent'),
    interact_agent: t('permInteract'),
    manage_agent: t('permManage'),
    delete_agent: t('permDelete'),
  }), [t]);

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('general');
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description || '');
  const [character, setCharacter] = useState<AgentCharacter>(agent.character || 'bot');
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt || '');
  const [model, setModel] = useState(agent.model || DEFAULT_MODEL);
  const [enabledTools, setEnabledTools] = useState<string[]>(toolsOf(agent));
  const [startingCommand, setStartingCommand] = useState(agent.startingCommand || '');
  const [jobStartCommand, setJobStartCommand] = useState(agent.jobStartCommand || '');
  const [autoStartTasks, setAutoStartTasks] = useState(agent.autoStartTasks ?? true);
  const [selectedToolCategory, setSelectedToolCategory] = useState<AgentToolCategory>('terminal');
  const [mcpConfigText, setMcpConfigText] = useState(() => mcpTextOf(agent));
  const [mcpConfigError, setMcpConfigError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /** Every field back to what the agent holds — on a new agent, and on Reset. */
  const resetFields = useCallback(() => {
    setName(agent.name);
    setDescription(agent.description || '');
    setCharacter(agent.character || 'bot');
    setSystemPrompt(agent.systemPrompt || '');
    setModel(agent.model || DEFAULT_MODEL);
    setEnabledTools(toolsOf(agent));
    setStartingCommand(agent.startingCommand || '');
    setJobStartCommand(agent.jobStartCommand || '');
    setAutoStartTasks(agent.autoStartTasks ?? true);
    setMcpConfigText(mcpTextOf(agent));
    setMcpConfigError(null);
    setSaveError(null);
  }, [agent]);

  useEffect(() => {
    resetFields();
  }, [agent.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onBack && !confirmingDelete) onBack();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onBack, confirmingDelete]);

  const hasChanges =
    name !== agent.name ||
    description !== (agent.description || '') ||
    character !== (agent.character || 'bot') ||
    systemPrompt !== (agent.systemPrompt || '') ||
    model !== (agent.model || DEFAULT_MODEL) ||
    JSON.stringify(enabledTools) !== JSON.stringify(toolsOf(agent)) ||
    startingCommand !== (agent.startingCommand || '') ||
    jobStartCommand !== (agent.jobStartCommand || '') ||
    autoStartTasks !== (agent.autoStartTasks ?? true) ||
    mcpConfigText !== mcpTextOf(agent);

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      // Build config with MCP servers
      let mcpServers = null;
      if (mcpConfigText.trim()) {
        try {
          mcpServers = JSON.parse(mcpConfigText);
        } catch {
          setMcpConfigError(t('mcpInvalidJson'));
          setActiveSection('integrations');
          setSaving(false);
          return;
        }
      }
      const existingConfig = (agent.config as Record<string, unknown>) || {};
      const newConfig = { ...existingConfig, mcpServers: mcpServers || undefined };
      // Clean up: remove mcpServers key if null
      if (!mcpServers) delete newConfig.mcpServers;

      await updateEntity(agent.id, {
        name: name.trim(),
        description: description.trim() || null,
        character,
        systemPrompt: systemPrompt.trim() || null,
        model,
        enabledTools: enabledTools.length > 0 ? enabledTools : [],
        startingCommand: startingCommand.trim() || null,
        jobStartCommand: jobStartCommand.trim() || null,
        autoStartTasks,
        config: Object.keys(newConfig).length > 0 ? newConfig : null,
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      console.error('Failed to save agent settings:', error);
      setSaveError(error instanceof Error ? error.message : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteEntity(agent.id);
      setConfirmingDelete(false);
      if (onBack) onBack();
    } catch (error) {
      console.error('Failed to delete agent:', error);
      setDeleteError(error instanceof Error && error.message ? error.message : t('deleteFailed'));
    } finally {
      setDeleting(false);
    }
  };

  const toggleTool = (toolId: string) => {
    setEnabledTools(prev => (prev.includes(toolId) ? prev.filter(x => x !== toolId) : [...prev, toolId]));
  };

  const renderGeneral = () => (
    <SettingsPage title={t('sectionGeneral')} purpose={t('generalPurpose')}>
      <SettingsSection title={t('profile')}>
        <FormRow label={t('name')} htmlFor="agent-name">
          <input
            id="agent-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={32}
            className={`${INPUT} w-64`}
            placeholder={t('agentNamePlaceholder')}
            disabled={agent.undeletable}
          />
        </FormRow>
        <FormRow label={t('description')} htmlFor="agent-description" hint={t('descriptionHint')}>
          <textarea
            id="agent-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('invokeCriteriaPlaceholder')}
            rows={2}
            className={`${TEXTAREA} w-full resize-y`}
          />
        </FormRow>
        <FormRow label={t('character')} labelId="agent-character-label">
          <CharacterPicker
            labelledBy="agent-character-label"
            characters={AVAILABLE_CHARACTERS}
            value={character}
            onChange={setCharacter}
            renderSprite={(id, hovered) => <AgentSprite status={hovered ? 'working' : 'standby'} character={id} size={28} />}
          />
        </FormRow>
      </SettingsSection>

      <SettingsSection title={t('work')}>
        <FormRow label={t('model')} htmlFor="agent-model">
          <Select id="agent-model" value={model} onChange={(e) => setModel(e.target.value)} className="w-64">
            <option value="claude-sonnet-4-6">{t('modelClaudeSonnet')}</option>
            <option value="claude-opus-4-6">{t('modelClaudeOpus')}</option>
            <option value="claude-haiku-4-5-20251001">{t('modelClaudeHaiku')}</option>
          </Select>
        </FormRow>
        <SwitchRow
          label={t('autoStartTasks')}
          hint={t('autoStartTasksDesc')}
          on={autoStartTasks}
          onToggle={setAutoStartTasks}
        />
      </SettingsSection>

      {agent.memory && (
        <SettingsSection title={t('memory')}>
          <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap font-mono text-xs text-slate-300">
            {typeof agent.memory === 'string' ? agent.memory : JSON.stringify(agent.memory, null, 2)}
          </pre>
        </SettingsSection>
      )}

      <SettingsSection title={t('deleteAgent')}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-slate-400">
            {agent.undeletable ? t('undeletableAgent') : t('deleteAgentDesc')}
          </p>
          <button
            type="button"
            onClick={() => { setDeleteError(null); setConfirmingDelete(true); }}
            disabled={deleting || agent.undeletable}
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-rose-400/50 px-3.5 text-xs font-medium text-rose-300 transition-colors enabled:hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {deleting ? t('deleting') : t('deleteAgent')}
          </button>
        </div>
      </SettingsSection>
    </SettingsPage>
  );

  const toolCategories = useMemo<ToolCategory<AgentToolCategory>[]>(
    () => [...INTERACTIVE_TOOLS, ...NON_INTERACTIVE_TOOLS].map((id) => ({
      id,
      label: t(AGENT_TOOL_CATEGORY_META[id].labelKey),
      description: t(AGENT_TOOL_CATEGORY_META[id].descKey),
      Icon: AGENT_TOOL_ICONS[id],
      canOpenOnStartup: AGENT_TOOL_CATEGORY_META[id].canOpenOnStartup,
      interactive: AGENT_TOOL_CATEGORY_META[id].interactive,
      tools: AGENT_TOOL_CATEGORIES[id],
    })),
    [t],
  );

  const renderTools = () => (
    <SettingsPage title={t('sectionTools')} purpose={t('toolsPurpose')} wide>
      <ToolCategoriesEditor
        categories={toolCategories}
        selected={selectedToolCategory}
        onSelect={setSelectedToolCategory}
        openOnStart={enabledTools}
        onToggleOpenOnStart={toggleTool}
        labels={{
          list: t('sectionTools'),
          interactive: t('interactive'),
          background: t('nonInteractive'),
          openOnStartFor: (tool) => t('openOnStartFor', { tool }),
          toolsCount: (count) => t('toolsCount', { count }),
        }}
      >
        {selectedToolCategory === 'terminal' && (
          <TerminalSettings
            startingCommand={startingCommand}
            onStartingCommandChange={setStartingCommand}
            jobStartCommand={jobStartCommand}
            onJobStartCommandChange={setJobStartCommand}
            t={t}
          />
        )}
      </ToolCategoriesEditor>
    </SettingsPage>
  );

  const renderIntegrations = () => (
    <SettingsPage title={t('sectionMcpServers')} purpose={t('mcpPurpose')}>
      <SettingsSection
        title={t('mcpServersCard')}
        action={
          <span className="flex items-center gap-1.5">
            {AGENT_MCP_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => {
                  setMcpConfigText(JSON.stringify(preset.config, null, 2));
                  setMcpConfigError(null);
                }}
                className="inline-flex h-7 items-center rounded-lg border border-slate-600 px-2.5 text-xs text-slate-200 transition-colors hover:bg-slate-700/60"
              >
                {t('usePreset', { name: preset.label })}
              </button>
            ))}
          </span>
        }
      >
        <textarea
          value={mcpConfigText}
          aria-label={t('mcpServersCard')}
          aria-invalid={mcpConfigError ? true : undefined}
          onChange={(e) => {
            setMcpConfigText(e.target.value);
            setMcpConfigError(null);
          }}
          placeholder={'{\n  "twitter": {\n    "command": "npx",\n    "args": ["-y", "twitter-openclaw"]\n  }\n}'}
          rows={12}
          spellCheck={false}
          className={`${TEXTAREA} w-full resize-y font-mono text-xs ${mcpConfigError ? '!border-rose-400' : ''}`}
        />
        {mcpConfigError ? (
          <p className="text-xs text-rose-300" role="alert">{mcpConfigError}</p>
        ) : (
          <p className="text-xs text-slate-400">{t('mcpHint')}</p>
        )}
      </SettingsSection>
    </SettingsPage>
  );

  const renderPermissions = () => (
    <SettingsPage title={t('sectionPermissions')} purpose={t('permissionsPurpose')}>
      <PermissionOverrides entityType="agent" entityId={agent.id} permissions={AGENT_PERMISSIONS} />
    </SettingsPage>
  );

  const showFooter = hasChanges || saved || !!saveError;

  return (
    <SettingsShell
      testId="agent-entity-settings"
      rail={
        <SettingsRail
          title={agent.name}
          subtitle={t('agentSettings')}
          label={t('agentSettings')}
          groups={RAIL}
          active={activeSection}
          onSelect={setActiveSection}
          onBack={onBack}
          backLabel={t('back')}
        />
      }
    >
      <div className="flex min-h-full flex-col">
        <div className="flex-1">
          {activeSection === 'general' && renderGeneral()}
          {activeSection === 'tools' && renderTools()}
          {activeSection === 'integrations' && renderIntegrations()}
          {activeSection === 'permissions' && renderPermissions()}
        </div>

        {showFooter && (
          <div className="sticky bottom-0 z-10 border-t border-slate-700/70 bg-slate-900/95 px-5 py-3 backdrop-blur lg:px-10">
            <div className="flex flex-wrap items-center gap-3">
              {saveError ? (
                <p className="min-w-0 flex-1 text-xs text-rose-300" role="alert">{saveError}</p>
              ) : (
                <p className={`min-w-0 flex-1 text-xs ${saved ? 'text-emerald-300' : 'text-slate-400'}`} role="status">
                  {saved ? t('changesSaved') : t('unsavedChanges')}
                </p>
              )}
              {!saved && (
                <>
                  <EditorButton onClick={resetFields} disabled={saving}>{t('reset')}</EditorButton>
                  <EditorButton primary busy={saving} onClick={handleSave} disabled={saving}>
                    {saving ? t('saving') : t('saveChanges')}
                  </EditorButton>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {confirmingDelete && (
        <ConfirmDialog
          title={t('deleteAgentNamed', { name: agent.name })}
          confirmLabel={deleting ? t('deleting') : t('actionDelete')}
          cancelLabel={t('cancel')}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={handleConfirmDelete}
        >
          {t('confirmDeleteAgentShort', { name: agent.name })}
        </ConfirmDialog>
      )}
    </SettingsShell>
  );
};
