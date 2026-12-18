import React from 'react';
import { useTranslation } from 'react-i18next';
import { Hash, Settings } from 'lucide-react';
import { ButtonSpinner, ConfirmDialog, Dialog, DialogError, Field, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../dialog/Dialog';
import { inputClass, SwitchRow, TEXTAREA } from '../settings/settingsForm';
import { deriveAgentName, type AgentWorkflowTemplateId } from '../../lib/agentTemplates';

// Re-exported so the many call sites that already import these from this module
// keep working; the definitions live in `lib/agentTemplates` so non-React code
// (the build launcher) can use them without pulling this module's React tree in.
export { deriveAgentName };
export type { AgentWorkflowTemplateId };

// ===========================================================================
// 1. NewAgentModal
// ===========================================================================

export interface NewAgentModalProps {
  isOpen: boolean;
  newAgentDescription: string;
  setNewAgentDescription: (v: string) => void;
  createAgentError: string | null;
  setCreateAgentError: (v: string | null) => void;
  isCreatingAgent: boolean;
  onCreateAgent: () => void;
  onClose: () => void;
  inputRef: React.Ref<HTMLTextAreaElement>;
}

export const NewAgentModal: React.FC<NewAgentModalProps> = ({
  isOpen,
  newAgentDescription,
  setNewAgentDescription,
  createAgentError,
  setCreateAgentError,
  isCreatingAgent,
  onCreateAgent,
  onClose,
  inputRef,
}) => {
  const { t } = useTranslation('sidebar');
  if (!isOpen) return null;
  return (
    <Dialog
      title={t('newAgent')}
      purpose={t('newAgentDesc')}
      onClose={onClose}
      busy={isCreatingAgent}
      size="lg"
      footerStart={createAgentError && <DialogError>{createAgentError}</DialogError>}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={isCreatingAgent} className={SECONDARY_BUTTON}>
            {t('common:cancel')}
          </button>
          <button
            type="button"
            onClick={onCreateAgent}
            disabled={!newAgentDescription.trim() || isCreatingAgent}
            title={t('tipCreateShortcut')}
            className={PRIMARY_BUTTON}
          >
            {isCreatingAgent && <ButtonSpinner />}
            {isCreatingAgent ? t('creating') : t('createAgent')}
          </button>
        </>
      }
    >
      <textarea
        ref={inputRef}
        value={newAgentDescription}
        aria-label={t('newAgentDesc')}
        onChange={(e) => {
          setNewAgentDescription(e.target.value);
          setCreateAgentError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onCreateAgent();
          }
        }}
        placeholder={t('newAgentPlaceholder')}
        rows={4}
        className={`${TEXTAREA} w-full resize-none`}
        disabled={isCreatingAgent}
      />
    </Dialog>
  );
};

// ===========================================================================
// 1d. NewAgentEntityModal (with template selection)
// ===========================================================================


export interface AgentEntityCreateData {
  name: string;
  description?: string;
  systemPrompt?: string;
  character?: string;
  model?: string;
  enabledTools?: string[];
  startingCommand?: string;
  jobStartCommand?: string;
  autoStartTasks?: boolean;
  /** Starter graph template. Defaults to 'general'. */
  template?: AgentWorkflowTemplateId;
}

export interface NewAgentEntityModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Creates the agent. A rejection keeps the dialog open and shows its message. */
  onSubmit: (data: AgentEntityCreateData) => Promise<void> | void;
  isCreating?: boolean;
  /** The template picked when the dialog opens. Defaults to General. */
  initialTemplate?: AgentWorkflowTemplateId;
}

// The agent template is a single, flat choice. The "(auto-PR)" templates are
// the autonomous coders: they run solo on their own branch (a Worktree node in
// the graph) and open a PR for review. The bare coder templates are interactive
// — you watch and steer them in a terminal. General is conversational and has
// no PR concept, so it has no auto-PR variant. Support is General with a
// support starter prompt: the agent that answers the widget's chat.
const TEMPLATES: { id: AgentWorkflowTemplateId; label: string; desc: string }[] = [
  { id: 'general',            label: 'General',               desc: 'Catch-all agent using any available tools.' },
  { id: 'support',            label: 'Support',               desc: 'Answers questions in the widget chat. Starts with a support prompt you can edit.' },
  { id: 'claude-code',        label: 'Claude Code',           desc: 'Anthropic Claude Code CLI. You watch and steer it in a terminal.' },
  { id: 'claude-code-widget', label: 'Claude Code (auto-PR)', desc: 'Claude Code that runs solo on its own branch and opens a PR for review.' },
  { id: 'codex',              label: 'Codex',                 desc: 'OpenAI Codex CLI. You watch and steer it in a terminal.' },
  { id: 'codex-widget',       label: 'Codex (auto-PR)',       desc: 'Codex that runs solo on its own branch and opens a PR for review.' },
];

export const NewAgentEntityModal: React.FC<NewAgentEntityModalProps> = ({
  isOpen,
  onClose,
  onSubmit,
  isCreating,
  initialTemplate = 'general',
}) => {
  const { t } = useTranslation('sidebar');
  const [name, setName] = React.useState('');
  // Whether the user has hand-edited the name. Until they do, the name tracks
  // the selection (deriveAgentName); once edited, we stop overwriting it.
  const [nameTouched, setNameTouched] = React.useState(false);
  const [template, setTemplate] = React.useState<AgentWorkflowTemplateId>(initialTemplate);
  const [error, setError] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (isOpen) {
      setTemplate(initialTemplate);
      setError(null);
      setNameTouched(false);
      setName(deriveAgentName(initialTemplate));
      // Select the derived name so the user can immediately type to replace it.
      setTimeout(() => inputRef.current?.select(), 0);
    }
  }, [isOpen, initialTemplate]);

  // Keep the name in sync with the selection until the user edits it themselves.
  React.useEffect(() => {
    if (isOpen && !nameTouched) setName(deriveAgentName(template));
  }, [template, isOpen, nameTouched]);

  if (!isOpen) return null;

  const canSubmit = !!name.trim() && !isCreating;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setError(null);
    try {
      await onSubmit({ name: name.trim(), template });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('createAgentFailed'));
    }
  };

  return (
    <Dialog
      title={t('createAgent')}
      onClose={onClose}
      busy={isCreating}
      onSubmit={handleSubmit}
      footerStart={error && <DialogError>{error}</DialogError>}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={isCreating} className={SECONDARY_BUTTON}>
            {t('common:cancel')}
          </button>
          <button type="submit" disabled={!canSubmit} className={PRIMARY_BUTTON}>
            {isCreating && <ButtonSpinner />}
            {isCreating ? t('creating') : t('createAgent')}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        {/* Template — a single, flat choice. The "(auto-PR)" entries are the
            autonomous coders (own branch + PR); the bare coders are interactive. */}
        <div role="radiogroup" aria-label="Template" className="overflow-hidden rounded-lg border border-slate-700/70 divide-y divide-slate-700/60">
          {TEMPLATES.map(tpl => {
            const selected = template === tpl.id;
            return (
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                key={tpl.id}
                onClick={() => setTemplate(tpl.id)}
                disabled={isCreating}
                className={`relative flex w-full items-start gap-3 px-4 py-3 text-left transition-colors disabled:opacity-50 ${selected ? 'bg-blue-900/30' : 'hover:bg-slate-800/60'}`}
              >
                {selected && <span className="absolute inset-y-0 left-0 w-0.5 bg-blue-300" aria-hidden />}
                <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${selected ? 'border-blue-300' : 'border-slate-600'}`}>
                  {selected && <span className="h-2 w-2 rounded-full bg-blue-300" />}
                </span>
                <span className="min-w-0">
                  <span className={`block text-sm font-medium ${selected ? 'text-slate-100' : 'text-slate-200'}`}>{tpl.label}</span>
                  <span className="mt-0.5 block text-xs text-slate-400">{tpl.desc}</span>
                </span>
              </button>
            );
          })}
        </div>

        <Field label="Name" htmlFor="new-agent-name">
          <input
            id="new-agent-name"
            ref={inputRef}
            type="text"
            value={name}
            onChange={(e) => { setName(e.target.value); setNameTouched(true); }}
            placeholder="e.g., Researcher, Coder, Assistant..."
            maxLength={50}
            className={inputClass()}
            disabled={isCreating}
          />
        </Field>
      </div>
    </Dialog>
  );
};

// ===========================================================================
// 2. DeleteAgentConfirmModal
// ===========================================================================

export interface DeleteAgentConfirmModalProps {
  agentId: string | null;
  onConfirm: (agentId: string) => void;
  onCancel: () => void;
  deleteButtonRef: React.Ref<HTMLButtonElement>;
}

export const DeleteAgentConfirmModal: React.FC<DeleteAgentConfirmModalProps> = ({
  agentId,
  onConfirm,
  onCancel,
  deleteButtonRef,
}) => {
  const { t } = useTranslation('sidebar');
  if (!agentId) return null;
  return (
    <ConfirmDialog
      title={t('deleteAgent')}
      tone="danger"
      confirmLabel={t('delete')}
      cancelLabel={t('common:cancel')}
      confirmRef={deleteButtonRef}
      onConfirm={() => onConfirm(agentId)}
      onCancel={onCancel}
    >
      <p>{t('deleteAgentMsg')}</p>
    </ConfirmDialog>
  );
};

// ===========================================================================
// 3. RestartServerConfirmModal
// ===========================================================================

export interface RestartServerConfirmModalProps {
  serverId: string | null;
  serverName: string;
  onConfirm: (serverId: string) => void;
  onCancel: () => void;
}

export const RestartServerConfirmModal: React.FC<RestartServerConfirmModalProps> = ({
  serverId,
  serverName,
  onConfirm,
  onCancel,
}) => {
  const { t } = useTranslation('sidebar');
  if (!serverId) return null;
  return (
    <ConfirmDialog
      title={t('restartServer')}
      confirmLabel={t('restart')}
      cancelLabel={t('common:cancel')}
      onConfirm={() => onConfirm(serverId)}
      onCancel={onCancel}
    >
      <p>
        {t('restartServerPrefix')} <span className="font-semibold text-slate-100">{serverName}</span>{t('restartServerSuffix')}
      </p>
    </ConfirmDialog>
  );
};

// ===========================================================================
// 4. LeaveServerConfirmModal
// ===========================================================================

export interface LeaveServerConfirmModalProps {
  serverId: string | null;
  serverName: string;
  onConfirm: (serverId: string) => void;
  onCancel: () => void;
}

export const LeaveServerConfirmModal: React.FC<LeaveServerConfirmModalProps> = ({
  serverId,
  serverName,
  onConfirm,
  onCancel,
}) => {
  const { t } = useTranslation('sidebar');
  if (!serverId) return null;
  return (
    <ConfirmDialog
      title={t('leaveServer')}
      tone="danger"
      confirmLabel={t('leaveServer')}
      cancelLabel={t('common:cancel')}
      onConfirm={() => onConfirm(serverId)}
      onCancel={onCancel}
    >
      <p>
        {t('leaveServerPrefix')} <span className="font-semibold text-slate-100">{serverName}</span>{t('leaveServerSuffix')}
      </p>
    </ConfirmDialog>
  );
};

// ===========================================================================
// 4b. OwnerCannotLeaveModal
// ===========================================================================
// The workspace owner can't leave their own server (there'd be no owner left);
// the server enforces this too (ServerService.leaveServer returns false for the
// owner). Rather than silently hiding "Leave server" from the owner, we still
// show it and, on click, explain why they can't leave and point them at the
// only real teardown path: deleting the workspace from Server Settings.

export interface OwnerCannotLeaveModalProps {
  open: boolean;
  onClose: () => void;
  onGoToSettings: () => void;
}

export const OwnerCannotLeaveModal: React.FC<OwnerCannotLeaveModalProps> = ({
  open,
  onClose,
  onGoToSettings,
}) => {
  const { t } = useTranslation('sidebar');
  if (!open) return null;
  return (
    <ConfirmDialog
      title={t('ownerCannotLeaveTitle', "You're the workspace owner")}
      confirmLabel={t('ownerCannotLeaveCta', 'Open Server Settings')}
      confirmIcon={<Settings className="h-3.5 w-3.5" aria-hidden />}
      cancelLabel={t('common:close')}
      onConfirm={onGoToSettings}
      onCancel={onClose}
    >
      <p>
        {t(
          'ownerCannotLeaveBody',
          "As the owner, you can't leave this workspace. If you no longer need it, you can delete the workspace from Server Settings.",
        )}
      </p>
    </ConfirmDialog>
  );
};

// ===========================================================================
// 4. NewChannelModal
// ===========================================================================

export interface NewChannelModalProps {
  isOpen: boolean;
  newChannelName: string;
  setNewChannelName: (v: string) => void;
  newChannelDescription: string;
  setNewChannelDescription: (v: string) => void;
  newAppChannelType: 'agent' | 'chat';
  setNewAppChannelType: (v: 'agent' | 'chat') => void;
  newChannelPrivate: boolean;
  setNewChannelPrivate: React.Dispatch<React.SetStateAction<boolean>>;
  isCreatingChannel: boolean;
  createChannelError: string | null;
  onSubmit: (e: React.FormEvent) => void;
  onClose: () => void;
}

export const NewChannelModal: React.FC<NewChannelModalProps> = ({
  isOpen,
  newChannelName,
  setNewChannelName,
  newChannelPrivate,
  setNewChannelPrivate,
  isCreatingChannel,
  createChannelError,
  onSubmit,
  onClose,
}) => {
  const { t } = useTranslation('sidebar');
  if (!isOpen) return null;
  return (
    <Dialog
      title={t('createChannel')}
      onClose={onClose}
      busy={isCreatingChannel}
      onSubmit={onSubmit}
      footerStart={createChannelError && <DialogError>{createChannelError}</DialogError>}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={isCreatingChannel} className={SECONDARY_BUTTON}>
            {t('common:cancel')}
          </button>
          <button type="submit" disabled={!newChannelName.trim() || isCreatingChannel} className={PRIMARY_BUTTON}>
            {isCreatingChannel && <ButtonSpinner />}
            {isCreatingChannel ? t('creating') : t('createChannel')}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label={t('channelName')} htmlFor="new-channel-name">
          <div className="relative">
            <Hash className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" aria-hidden />
            <input
              id="new-channel-name"
              type="text"
              value={newChannelName}
              onChange={(e) => setNewChannelName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
              placeholder={t('channelNamePlaceholder')}
              maxLength={32}
              className={`${inputClass()} pl-9`}
              autoFocus
            />
          </div>
        </Field>
        <SwitchRow
          label={t('privateChannel')}
          on={newChannelPrivate}
          onToggle={(on) => setNewChannelPrivate(on)}
        />
      </div>
    </Dialog>
  );
};
