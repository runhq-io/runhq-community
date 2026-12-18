import React from 'react';
import { Rocket } from 'lucide-react';
import {
  AUTO_CLOSE_MIN_THRESHOLD_MS,
  DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS,
  DEFAULT_DEPLOY_ENV_COLOR,
  type AutoCloseDeployedJobsConfig,
  type DeployEnvironment,
} from '@runhq/server-protocol';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormRow, Select, SwitchRow, UNIT_INPUT } from '../../components/settings/settingsForm';
import { StatusChip } from '../../components/users/crmControls';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_THRESHOLD_MS = DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS;

type AutoCloseUnit = 'hours' | 'days';

/** Form shape held by the parent page; pure presentation lives here. */
export interface AutoCloseFormState {
  enabled: boolean;
  thresholdValue: number;
  unit: AutoCloseUnit;
  /**
   * Deploy-environment ids this rule is scoped to. Empty = apply to ALL deployed
   * environments (the default). Mirrors {@link AutoCloseDeployedJobsConfig.environmentIds}.
   */
  environmentIds: string[];
}

export function thresholdMsToForm(ms: number | undefined): { value: number; unit: AutoCloseUnit } {
  const safe = Math.max(ms ?? DEFAULT_THRESHOLD_MS, AUTO_CLOSE_MIN_THRESHOLD_MS);
  if (safe % DAY_MS === 0) return { value: safe / DAY_MS, unit: 'days' };
  return { value: Math.max(1, Math.round(safe / HOUR_MS)), unit: 'hours' };
}

export function formToThresholdMs(value: number, unit: AutoCloseUnit): number {
  const ms = unit === 'days' ? value * DAY_MS : value * HOUR_MS;
  return Math.max(ms, AUTO_CLOSE_MIN_THRESHOLD_MS);
}

/**
 * Build form state from a project's stored config (or defaults when absent).
 *
 * No stored config means a project created before new projects were seeded with
 * one — the rule stays OFF for those, and only the threshold falls back to the
 * shared default so the disabled inputs still show a sensible value.
 */
export function readAutoCloseForm(cfg: AutoCloseDeployedJobsConfig | null | undefined): AutoCloseFormState {
  if (!cfg) {
    const { value, unit } = thresholdMsToForm(DEFAULT_THRESHOLD_MS);
    return { enabled: false, thresholdValue: value, unit, environmentIds: [] };
  }
  const { value, unit } = thresholdMsToForm(cfg.deployedThresholdMs);
  return { enabled: cfg.enabled, thresholdValue: value, unit, environmentIds: cfg.environmentIds ?? [] };
}

/** Serialize form state back to the stored config shape. */
export function formToAutoCloseConfig(form: AutoCloseFormState): AutoCloseDeployedJobsConfig {
  return {
    enabled: form.enabled,
    deployedThresholdMs: formToThresholdMs(form.thresholdValue, form.unit),
    // Omit when empty so "apply to all environments" persists as the absence of
    // the field (matches the server-side default), keeping configs minimal.
    ...(form.environmentIds.length ? { environmentIds: form.environmentIds } : {}),
  };
}

interface JobsSectionProps {
  value: AutoCloseFormState;
  onChange: (next: AutoCloseFormState) => void;
  /** The project's configured deploy environments — the scope options for the cleanup rule. */
  environments: DeployEnvironment[];
  /** Jump to the Deploy settings section (used by the hint when no environments exist). */
  onOpenDeploy: () => void;
  /**
   * The Automation card — what a finished job's pull request does by itself.
   * It saves as it changes (unlike this section's Save-bar form), so the page
   * hands it in already built rather than threading its state through here.
   */
  automation?: React.ReactNode;
}

export const JobsSection: React.FC<JobsSectionProps> = ({ value, onChange, environments, onOpenDeploy, automation }) => {
  const onThresholdChange = (raw: string) => {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 1) onChange({ ...value, thresholdValue: n });
    else if (raw === '') onChange({ ...value, thresholdValue: 1 });
  };
  const onUnitChange = (unit: AutoCloseUnit) => onChange({ ...value, unit });

  // Named environments only — an unnamed env is never saved, so it can't be a
  // meaningful scope option. "All environments" is represented by an empty set.
  const namedEnvs = environments.filter((e) => e.name.trim().length > 0);
  const scopeAll = value.environmentIds.length === 0;
  const toggleEnv = (id: string) => {
    const set = new Set(value.environmentIds);
    if (set.has(id)) set.delete(id); else set.add(id);
    // Drop ids that no longer correspond to a named environment so the stored
    // scope can't accumulate stale references as environments are renamed/removed.
    const valid = namedEnvs.map((e) => e.id);
    onChange({ ...value, environmentIds: [...set].filter((x) => valid.includes(x)) });
  };
  const setScopeAll = () => onChange({ ...value, environmentIds: [] });

  const CHECKBOX = 'h-4 w-4 rounded border-slate-600 bg-slate-900 accent-blue-300';

  return (
    <div className={SECTIONS}>
      {automation}
      {/* Deployed session cleanup: once a task has shipped for long enough, no
          one re-opens its coding session — close it (agent, terminal,
          container, preview, browser) and archive the job. The worktree and the
          archived job stay reachable from the task. */}
      <SettingsSection
        title="Shipped jobs"
        badge={<StatusChip tone={value.enabled ? 'good' : 'neutral'}>{value.enabled ? 'On' : 'Off'}</StatusChip>}
      >
        <SwitchRow
          label="Close their sessions"
          hint="Stops the job’s live session and archives it. Pinned jobs and worktrees are kept."
          on={value.enabled}
          onToggle={(on) => onChange({ ...value, enabled: on })}
        />

        <div className={`space-y-4 ${value.enabled ? '' : 'pointer-events-none opacity-50'}`}>
          <FormRow label="After" htmlFor="auto-close-threshold" note="From the first deploy. At least 1 hour.">
            <input
              id="auto-close-threshold"
              type="number"
              min={1}
              step={1}
              value={value.thresholdValue}
              onChange={(e) => onThresholdChange(e.target.value)}
              className={`${UNIT_INPUT} !w-24 !pr-3`}
            />
            <Select
              value={value.unit}
              onChange={(e) => onUnitChange(e.target.value as AutoCloseUnit)}
              aria-label="Unit"
              className="w-28"
            >
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </Select>
          </FormRow>

          <FormRow label="Deployed to" stack>
            {namedEnvs.length === 0 ? (
              <p className="pt-2 text-sm text-slate-400">
                Any deploy.{' '}
                <button type="button" onClick={onOpenDeploy} className="text-blue-300 hover:text-blue-200">
                  Set up environments
                </button>
              </p>
            ) : (
              <div className="space-y-2 pt-2">
                <label className="flex cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={scopeAll} onChange={setScopeAll} className={CHECKBOX} />
                  <span className="text-sm text-slate-200">Any environment</span>
                </label>
                {namedEnvs.map((env) => (
                  <label key={env.id} className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={value.environmentIds.includes(env.id)}
                      onChange={() => toggleEnv(env.id)}
                      className={CHECKBOX}
                    />
                    <Rocket className="h-3.5 w-3.5 shrink-0" style={{ color: env.color || DEFAULT_DEPLOY_ENV_COLOR }} aria-hidden />
                    <span className="text-sm text-slate-200">{env.name}</span>
                  </label>
                ))}
              </div>
            )}
          </FormRow>
        </div>
      </SettingsSection>
    </div>
  );
};
