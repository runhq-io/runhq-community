import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ClipboardCheck, Gauge, Plus, Scale, ShieldCheck, Trash2, Wrench } from 'lucide-react';
import type { DeployAudit, DeployAuditKind, DeployAuditScope, DeployAuditSeverity, DeployEnvironment } from '@runhq/server-protocol';
import { DEPLOY_AUDIT_KINDS, DEPLOY_AUDIT_SEVERITIES, deployAuditPreset, normalizeDeployAuditCooldownHours } from '@runhq/server-protocol';
import {
  AUDIT_SCOPE_LABEL,
  auditCooldownLabel,
  blankDeployAudit,
  deployAuditEmpty,
  deployAuditInvalid,
  deployAuditNameMissing,
  deployAuditSkillUrlInvalid,
} from '@runhq/ui';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { ListDetail, ListDetailPane, useListSelection } from '../../components/settings/ListDetail';
import { FormRow, Select, TEXTAREA, inputClass } from '../../components/settings/settingsForm';
import { SECONDARY_BUTTON, Switch } from '../../components/users/crmControls';

/**
 * Settings › Deploy › Audits: the agent reviews a deploy runs between its tests
 * and its deploy command. Controlled, like the environments above it — the
 * page owns the audits as part of the same `deployConfig` draft and its Save
 * bar commits both. Array order is run order.
 */

const KIND_LABEL: Record<DeployAuditKind, string> = {
  security: 'Security',
  compliance: 'Compliance',
  performance: 'Performance',
  refactoring: 'Refactoring',
  custom: 'Custom',
};

const KIND_ICON: Record<DeployAuditKind, React.ComponentType<{ className?: string }>> = {
  security: ShieldCheck,
  compliance: Scale,
  performance: Gauge,
  refactoring: Wrench,
  custom: ClipboardCheck,
};

const BLOCK_LABEL: Record<DeployAuditSeverity, string> = {
  critical: 'Critical',
  high: 'High or above',
  medium: 'Medium or above',
  low: 'Low or above',
  info: 'Any finding',
};


/** What a rail row and the add menu say about blocking: the severity, or report only. */
const blockSummary = (blockAt: DeployAuditSeverity | null): string =>
  blockAt ? `Blocks at ${BLOCK_LABEL[blockAt].replace(' or above', '+')}` : 'Report only';

/** A rail row's line: what blocks, whether it fixes what it blocks, whether it runs by default. */
const auditSummary = (audit: DeployAudit): string =>
  [
    blockSummary(audit.blockAt),
    audit.blockAt && audit.fixFindings && 'Auto-fix',
    audit.cooldownHours && `Every ${auditCooldownLabel(audit.cooldownHours)}`,
    !audit.enabled && 'Off by default',
  ].filter(Boolean).join(' · ');

/** A skill repo as people name it: `cloudflare/security-audit-skill`. */
const skillRepoName = (url: string): string => {
  try {
    return new URL(url).pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '') || url;
  } catch {
    return url;
  }
};

/** The environments an audit is scoped to that still exist. Empty = every environment. */
const scopedEnvironmentIds = (audit: DeployAudit, environments: readonly DeployEnvironment[]): string[] =>
  (audit.environmentIds ?? []).filter((id) => environments.some((env) => env.id === id));

/** Prose instructions: grows with its text, like the command fields above. */
const InstructionsTextarea: React.FC<{ id: string; value: string; onChange: (value: string) => void; invalid?: boolean }> = ({
  id,
  value,
  onChange,
  invalid,
}) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrowTextarea(ref, value);
  return (
    <textarea
      ref={ref}
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      rows={5}
      aria-invalid={invalid}
      placeholder="What the auditor looks for and reports"
      data-testid="deploy-audit-instructions"
      className={`${TEXTAREA} max-h-96 min-h-[7rem] w-full resize-y overflow-y-auto leading-relaxed ${invalid ? '!border-rose-400' : ''}`}
    />
  );
};

const MENU_WIDTH = 280;

/** "Add ▾": one entry per kind, each with what its preset fills in. A portal, so the rail's card never crops it. */
const AddAuditMenu: React.FC<{ onAdd: (kind: DeployAuditKind) => void; disabled?: boolean }> = ({ onAdd, disabled }) => {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, btnRef, menuRef, MENU_WIDTH);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid="add-deploy-audit"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={SECONDARY_BUTTON}
      >
        <Plus className="h-3.5 w-3.5" /> Add audit <ChevronDown className="h-3 w-3 text-slate-400" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: MENU_WIDTH,
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 overflow-hidden rounded-lg border border-slate-600 bg-slate-800 py-1 shadow-xl"
        >
          {DEPLOY_AUDIT_KINDS.map((kind) => {
            const Icon = KIND_ICON[kind];
            const preset = deployAuditPreset(kind);
            const about = kind === 'custom'
              ? 'Your own instructions'
              : [preset.skillUrl && skillRepoName(preset.skillUrl), blockSummary(preset.blockAt)].filter(Boolean).join(' · ');
            return (
              <button
                key={kind}
                type="button"
                role="menuitem"
                data-testid={`add-deploy-audit-${kind}`}
                onClick={() => { setOpen(false); onAdd(kind); }}
                className="flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-slate-700/60 focus:bg-slate-700/60 focus:outline-none"
              >
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-slate-100">{KIND_LABEL[kind]}</span>
                  <span className="mt-0.5 block truncate text-xs leading-snug text-slate-400">{about}</span>
                </span>
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
};

type CooldownUnit = 'hours' | 'days';
const UNIT_HOURS: Record<CooldownUnit, number> = { hours: 1, days: 24 };

/**
 * Cooldown: a number and its unit, stored as whole hours. Empty = none (it
 * runs on every deploy). The unit is the field's own: typing 48 in hours
 * stays 48 hours rather than jumping to 2 days.
 */
const CooldownField: React.FC<{ id: string; hours: number | undefined; onChange: (hours: number | undefined) => void }> = ({ id, hours, onChange }) => {
  // What the field shows, and the stored hours it stands for.
  const fromHours = (h: number | undefined) => {
    const unit: CooldownUnit = h && h % 24 === 0 ? 'days' : 'hours';
    return { text: h ? String(h / UNIT_HOURS[unit]) : '', unit, hours: h };
  };
  const [draft, setDraft] = useState(() => fromHours(hours));
  // Changed from outside (the draft discarded, a save normalizing it): show that.
  if (draft.hours !== hours) setDraft(fromHours(hours));
  const { text, unit } = draft;
  const commit = (nextText: string, nextUnit: CooldownUnit) => {
    const n = Number(nextText);
    const next = nextText.trim() && Number.isFinite(n) ? normalizeDeployAuditCooldownHours(n * UNIT_HOURS[nextUnit]) : undefined;
    setDraft({ text: nextText, unit: nextUnit, hours: next });
    onChange(next);
  };
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={1}
        step={1}
        value={text}
        onChange={(e) => commit(e.target.value, unit)}
        placeholder="None"
        data-testid="deploy-audit-cooldown"
        className={`${inputClass()} w-24`}
      />
      <Select
        value={unit}
        onChange={(e) => commit(text, e.target.value as CooldownUnit)}
        aria-label="Cooldown unit"
        data-testid="deploy-audit-cooldown-unit"
        className="w-28"
      >
        <option value="hours">hours</option>
        <option value="days">days</option>
      </Select>
    </div>
  );
};

/** "All" or a chosen set of environments, as toggles. None chosen = all. */
const EnvironmentPicker: React.FC<{
  audit: DeployAudit;
  environments: readonly DeployEnvironment[];
  onChange: (environmentIds: string[] | undefined) => void;
}> = ({ audit, environments, onChange }) => {
  const chosen = scopedEnvironmentIds(audit, environments);
  const pill = (on: boolean) =>
    `inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition-colors ${
      on ? 'border-blue-300 bg-blue-300/15 text-blue-100' : 'border-slate-600 text-slate-300 hover:bg-slate-700/60 hover:text-slate-100'
    }`;
  const toggle = (id: string) => {
    const next = chosen.includes(id) ? chosen.filter((e) => e !== id) : [...chosen, id];
    // Kept in the environments' own order, so the stored list reads like the rail.
    const ordered = environments.map((env) => env.id).filter((e) => next.includes(e));
    onChange(ordered.length ? ordered : undefined);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Environments" data-testid="deploy-audit-envs">
      <button type="button" aria-pressed={chosen.length === 0} onClick={() => onChange(undefined)} className={pill(chosen.length === 0)}>
        All
      </button>
      {environments.map((env) => (
        <button
          key={env.id}
          type="button"
          aria-pressed={chosen.includes(env.id)}
          onClick={() => toggle(env.id)}
          className={pill(chosen.includes(env.id))}
        >
          {env.name.trim() || 'New environment'}
        </button>
      ))}
    </div>
  );
};

export const DeployAuditsEditor: React.FC<{
  audits: DeployAudit[];
  onChange: (audits: DeployAudit[]) => void;
  /** The draft's environments — what an audit can be scoped to. */
  environments: DeployEnvironment[];
  /** Go to the Environments tab, when there is none yet to add an audit to. */
  onOpenEnvironments?: () => void;
}> = ({ audits, onChange, environments, onOpenEnvironments }) => {
  const [selectedId, select] = useListSelection(audits.map((a) => a.id));

  const patch = useCallback((id: string, updates: Partial<DeployAudit>) => {
    onChange(audits.map((a) => (a.id === id ? { ...a, ...updates } : a)));
  }, [audits, onChange]);

  const remove = useCallback((id: string) => {
    onChange(audits.filter((a) => a.id !== id));
  }, [audits, onChange]);

  const add = useCallback((kind: DeployAuditKind) => {
    const audit = blankDeployAudit(kind);
    onChange([...audits, audit]);
    select(audit.id);
  }, [audits, onChange, select]);

  const reorder = useCallback((orderedIds: string[]) => {
    const byId = new Map(audits.map((a) => [a.id, a]));
    onChange(orderedIds.map((id) => byId.get(id)).filter((a): a is DeployAudit => !!a));
  }, [audits, onChange]);

  // The workspace keeps a deploy config only with an environment, so audits
  // without one have nowhere to live.
  if (environments.length === 0) {
    return (
      <SettingsSection title="Audits" action={<AddAuditMenu onAdd={add} disabled />}>
        <p className="text-sm text-slate-400" data-testid="deploy-audits-need-env">
          {onOpenEnvironments
            ? <><button type="button" onClick={onOpenEnvironments} className="text-blue-300 hover:text-blue-200">Add an environment</button> first.</>
            : 'Add an environment first.'}
          {audits.length > 0 && ` ${audits.length} audit${audits.length === 1 ? '' : 's'} won’t be saved without one.`}
        </p>
      </SettingsSection>
    );
  }

  if (audits.length === 0) {
    return (
      <SettingsSection title="Audits" action={<AddAuditMenu onAdd={add} />}>
        <p className="text-sm text-slate-400" data-testid="deploy-audits-empty">No audits. Deploys go from tests straight to the deploy command.</p>
      </SettingsSection>
    );
  }

  const multiple = audits.length >= 2;
  const selected = audits.find((a) => a.id === selectedId) ?? null;

  const renderAudit = (audit: DeployAudit, index: number) => {
    const Icon = KIND_ICON[audit.kind] ?? ClipboardCheck;
    const nameMissing = deployAuditNameMissing(audit);
    const empty = deployAuditEmpty(audit);
    const skillInvalid = deployAuditSkillUrlInvalid(audit);
    const scopedGone = (audit.environmentIds?.length ?? 0) > 0 && scopedEnvironmentIds(audit, environments).length === 0;
    const fieldId = (f: string) => `deploy-audit-${audit.id}-${f}`;
    const auditName = audit.name.trim() || 'this audit';
    return (
      <ListDetailPane
        icon={<Icon className="h-4 w-4 text-slate-300" />}
        title={audit.name.trim() || <span className="text-slate-400">New audit</span>}
        kind={multiple ? `Runs ${index + 1} of ${audits.length}` : undefined}
        testId="deploy-audit-detail"
        actions={
          <button
            type="button"
            onClick={() => remove(audit.id)}
            title="Remove audit"
            aria-label={`Remove ${auditName}`}
            data-testid="deploy-audit-remove"
            className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        }
      >
        <FormRow label="Name" htmlFor={fieldId('name')}>
          <input
            id={fieldId('name')}
            type="text"
            value={audit.name}
            onChange={(e) => patch(audit.id, { name: e.target.value })}
            placeholder={deployAuditPreset(audit.kind).name || 'Accessibility'}
            aria-invalid={nameMissing}
            data-testid="deploy-audit-name"
            className={`${inputClass({ invalid: nameMissing })} sm:max-w-xs`}
          />
          {nameMissing && <span className="basis-full text-xs text-rose-300">Needs a name.</span>}
        </FormRow>
        <FormRow label="Instructions" htmlFor={fieldId('instructions')} hint="The auditor’s prompt." stack>
          <InstructionsTextarea
            id={fieldId('instructions')}
            value={audit.instructions}
            onChange={(v) => patch(audit.id, { instructions: v })}
            invalid={empty}
          />
          {empty && (
            <span className="block text-xs text-rose-300">Needs instructions or a skill — empty audits aren’t saved.</span>
          )}
        </FormRow>
        <FormRow label="Skill repo" htmlFor={fieldId('skill')} hint="Optional.">
          <input
            id={fieldId('skill')}
            type="url"
            inputMode="url"
            value={audit.skillUrl ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              // Cleared: no skill, so no skill name either (the workspace drops one without the other).
              patch(audit.id, v ? { skillUrl: v } : { skillUrl: undefined, skillName: undefined });
            }}
            placeholder="https://github.com/org/skill-repo"
            aria-invalid={skillInvalid}
            data-testid="deploy-audit-skill-url"
            className={`${inputClass({ mono: true, invalid: skillInvalid })} sm:max-w-md`}
          />
          {skillInvalid && (
            <span className="basis-full text-xs text-rose-300">Not an https git URL. Fix it or leave it empty.</span>
          )}
        </FormRow>
        {audit.skillUrl?.trim() && (
          <FormRow label="Skill name" htmlFor={fieldId('skill-name')} hint="When the repo has several.">
            <input
              id={fieldId('skill-name')}
              type="text"
              value={audit.skillName ?? ''}
              onChange={(e) => patch(audit.id, { skillName: e.target.value || undefined })}
              placeholder="The first in the repo"
              data-testid="deploy-audit-skill-name"
              className={`${inputClass({ mono: true })} sm:max-w-xs`}
            />
          </FormRow>
        )}
        <FormRow label="What it reviews" htmlFor={fieldId('scope')}>
          <Select
            id={fieldId('scope')}
            value={audit.scope}
            onChange={(e) => patch(audit.id, { scope: e.target.value as DeployAuditScope })}
            data-testid="deploy-audit-scope"
            className="w-full sm:max-w-xs"
          >
            {(['changes', 'project'] as const).map((scope) => (
              <option key={scope} value={scope}>{AUDIT_SCOPE_LABEL[scope]}</option>
            ))}
          </Select>
        </FormRow>
        <FormRow label="Blocks the deploy at" htmlFor={fieldId('block')}>
          <Select
            id={fieldId('block')}
            value={audit.blockAt ?? ''}
            onChange={(e) => patch(audit.id, { blockAt: (e.target.value || null) as DeployAuditSeverity | null })}
            data-testid="deploy-audit-block-at"
            className="w-full sm:max-w-xs"
          >
            {/* "Any finding" is kept for an audit stored with it, not offered fresh. */}
            {DEPLOY_AUDIT_SEVERITIES.filter((s) => s !== 'info' || audit.blockAt === 'info').map((severity) => (
              <option key={severity} value={severity}>{BLOCK_LABEL[severity]}</option>
            ))}
            <option value="">Never — report only</option>
          </Select>
        </FormRow>
        {audit.blockAt && (
          <FormRow
            label="Fix what it blocks"
            hint="Starts a job on the findings."
            note={audit.fixFindings && audit.fixArmedBy ? `Fix tasks are filed as ${audit.fixArmedBy.userName}.` : undefined}
          >
            <Switch
              on={audit.fixFindings === true}
              label="Fix what it blocks"
              onToggle={() => patch(audit.id, { fixFindings: !audit.fixFindings })}
            />
          </FormRow>
        )}
        <FormRow
          label="Environments"
          note={scopedGone ? <span className="text-amber-300">Its environments were removed — pick one, or it is deleted on save.</span> : undefined}
        >
          <EnvironmentPicker
            audit={audit}
            environments={environments}
            onChange={(environmentIds) => patch(audit.id, { environmentIds })}
          />
        </FormRow>
        <FormRow label="Run by default">
          <Switch on={audit.enabled} label="Run by default" onToggle={() => patch(audit.id, { enabled: !audit.enabled })} />
        </FormRow>
        <FormRow
          label="Cooldown"
          htmlFor={fieldId('cooldown')}
          hint={audit.scope === 'project'
            ? 'Whole project once per cooldown; deploys in between review the changes and re-check open findings.'
            : 'Unticked after a pass until it’s up.'}
        >
          <CooldownField
            key={audit.id}
            id={fieldId('cooldown')}
            hours={audit.cooldownHours}
            onChange={(cooldownHours) => { if (cooldownHours !== audit.cooldownHours) patch(audit.id, { cooldownHours }); }}
          />
        </FormRow>
      </ListDetailPane>
    );
  };

  return (
    <ListDetail
      label="Deploy audits"
      testId="deploy-audits"
      selectedId={selectedId}
      onSelect={select}
      reorderHint="Drag to reorder, or press ↑/↓ — audits run in this order"
      reorderLabel={(name) => `Move ${name}`}
      toolbar={<AddAuditMenu onAdd={add} />}
      groups={[{
        id: 'audits',
        heading: 'Audits',
        items: audits.map((audit, index) => {
          const Icon = KIND_ICON[audit.kind] ?? ClipboardCheck;
          return {
            id: audit.id,
            icon: <Icon className="h-4 w-4 text-slate-300" />,
            title: audit.name.trim() || 'New audit',
            label: audit.name.trim() || 'New audit',
            subtitle: auditSummary(audit),
            invalid: deployAuditInvalid(audit),
            badge: multiple && (
              <span
                title={`Runs ${index + 1} of ${audits.length}`}
                className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-slate-700/70 px-1.5 text-[11px] font-semibold tabular-nums text-slate-300"
              >
                {index + 1}
              </span>
            ),
            testId: 'deploy-audit-row',
          };
        }),
        onReorder: reorder,
      }]}
    >
      {selected && renderAudit(selected, audits.indexOf(selected))}
    </ListDetail>
  );
};
