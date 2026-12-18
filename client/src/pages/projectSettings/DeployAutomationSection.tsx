import React from 'react';
import { AlertTriangle, Loader } from 'lucide-react';
import {
  autoDeployReadiness,
  deployEnvironmentBranch,
  autoFixTestsReadiness,
  DEFAULT_AUTO_FIX_TESTS_CONFIG,
  MAX_AUTO_DEPLOY_DELAY_MS,
  MAX_AUTO_FIX_TESTS_ATTEMPTS,
  type AutoDeployConfig,
  type AutoFixTestsConfig,
  type Project,
  type ProjectGithubLink,
} from '@runhq/server-protocol';
import { serverBridge, useProjectStore } from '@runhq/ui';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { FormRow, LinkButton, Said, Select, UnitField } from '../../components/settings/settingsForm';
import { useProjectGithub } from '../../hooks/useProjectGithub';
import { ScheduledDeployNote } from '../../components/deploy/ScheduledDeployNote';
import { AutoToggle } from './AutoToggle';
import { useTodoStore } from '@/stores/todoStore';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
type WaitUnit = 'minutes' | 'hours';

/** The stored wait as the form shows it: whole hours when it is some, minutes otherwise. */
export function delayToForm(delayMs: number): { value: number; unit: WaitUnit } {
  if (delayMs > 0 && delayMs % HOUR_MS === 0) return { value: delayMs / HOUR_MS, unit: 'hours' };
  return { value: Math.round(delayMs / MINUTE_MS), unit: 'minutes' };
}

export function formToDelay(value: number, unit: WaitUnit): number {
  return Math.min(value * (unit === 'hours' ? HOUR_MS : MINUTE_MS), MAX_AUTO_DEPLOY_DELAY_MS);
}

/**
 * Deploy after merging: a switch, and — while on — which environment and how
 * long to wait. The wait restarts on every merge, which is what turns a burst
 * of merges into one deploy; the note under it says so.
 */
const DeployAfterMerging: React.FC<{
  project: Project;
  onOpenEnvironment: (environmentId: string) => void;
  onError: (message: string) => void;
}> = ({ project, onOpenEnvironment, onError }) => {
  const config: AutoDeployConfig = project.autoDeploy ?? { enabled: false, environmentId: null, delayMs: HOUR_MS };
  const environments = (project.deployConfig?.environments ?? []).filter((e) => e.name.trim().length > 0);
  const readiness = autoDeployReadiness(project);
  const wait = delayToForm(config.delayMs);

  const save = (change: Partial<AutoDeployConfig>) => {
    const api = serverBridge()?.deploy;
    if (!api?.setAuto) return Promise.reject(new Error('Not connected to the workspace'));
    return api.setAuto(project.id, change).then((updated) => useProjectStore.getState().applyProject(updated));
  };
  const saveQuietly = (change: Partial<AutoDeployConfig>) => {
    save(change).catch((err: unknown) => onError(err instanceof Error ? err.message : 'Failed to update deploy after merging'));
  };

  // Turning it on names an environment in the same write: the one that deploys
  // the branch work merges into, when there is one.
  const toggle = (on: boolean) => {
    if (!on) return save({ enabled: false });
    const environmentId = (config.environmentId && environments.some((e) => e.id === config.environmentId))
      ? config.environmentId
      : (environments.find((e) => e.branch === project.baseBranch) ?? environments[0])?.id ?? null;
    return save({ enabled: true, environmentId });
  };

  const noEnvironments = environments.length === 0;
  const branch = project.baseBranch ?? 'the base branch';

  return (
    <>
      <AutoToggle
        title="Deploy after merging"
        description={noEnvironments
          ? 'Set up a deploy environment first.'
          : `Deploys when work merges into ${branch}. Merges that land while it waits ship together in one deploy.`}
        enabled={config.enabled}
        disabled={noEnvironments}
        label="Deploy after merging"
        onToggle={toggle}
        onError={onError}
      />
      {config.enabled && !noEnvironments && (
        <div className="space-y-4 border-l border-slate-700/70 pl-4">
          <FormRow label="Environment" htmlFor="auto-deploy-env">
            <Select
              id="auto-deploy-env"
              value={config.environmentId ?? ''}
              onChange={(e) => saveQuietly({ environmentId: e.target.value || null })}
              className="w-full sm:w-72"
            >
              {!config.environmentId && <option value="">Choose an environment</option>}
              {config.environmentId && !environments.some((e) => e.id === config.environmentId) && (
                <option value={config.environmentId}>(removed environment)</option>
              )}
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}{env.branch ? ` · ${env.branch}` : ''}</option>
              ))}
            </Select>
          </FormRow>
          <FormRow
            label="Wait"
            htmlFor="auto-deploy-wait"
            note="After the last merge — each new merge restarts the wait. 0 deploys right away."
          >
            <UnitField
              id="auto-deploy-wait"
              min={0}
              max={wait.unit === 'hours' ? MAX_AUTO_DEPLOY_DELAY_MS / HOUR_MS : MAX_AUTO_DEPLOY_DELAY_MS / MINUTE_MS}
              value={wait.value}
              onCommit={(n) => saveQuietly({ delayMs: formToDelay(n, wait.unit) })}
            />
            <Select
              value={wait.unit}
              onChange={(e) => saveQuietly({ delayMs: formToDelay(wait.value, e.target.value as WaitUnit) })}
              aria-label="Wait unit"
              className="w-28"
            >
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
            </Select>
          </FormRow>
          <AutoDeployProblem readiness={readiness} onOpenEnvironment={onOpenEnvironment} />
          <ScheduledDeployNote project={project} canCancel />
        </div>
      )}
    </>
  );
};

/** Why nothing merging would start a deploy, said beside the setting — with the fix. */
const AutoDeployProblem: React.FC<{
  readiness: ReturnType<typeof autoDeployReadiness>;
  onOpenEnvironment: (environmentId: string) => void;
}> = ({ readiness, onOpenEnvironment }) => {
  let text: string | null = null;
  switch (readiness.state) {
    case 'no_environment': text = 'Choose the environment to deploy.'; break;
    case 'environment_missing': text = 'That environment was removed — choose another.'; break;
    case 'no_command': text = `${readiness.environment.name} has no deploy command.`; break;
    case 'branch_mismatch':
      text = `${readiness.environment.name} deploys ${readiness.environment.branch}, but work merges into ${readiness.baseBranch} — merges won’t start it.`;
      break;
    default: return null;
  }
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-xs text-amber-200" role="status">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
      {text}
      {(readiness.state === 'no_command' || readiness.state === 'branch_mismatch') && (
        <LinkButton onClick={() => onOpenEnvironment(readiness.environment.id)} className="!h-6">
          Open {readiness.environment.name}
        </LinkButton>
      )}
    </p>
  );
};

/**
 * Fix failed deploys: a switch, and — while on — which environment's failed
 * deploys (its tests or its deploy command) and how many fix jobs in a row.
 * Under it, what would keep a fix from shipping by itself (the other switches
 * the loop runs through), and where the loop stands.
 */
const FixFailedDeploys: React.FC<{
  project: Project;
  link: ProjectGithubLink;
  onOpenEnvironment: (environmentId: string) => void;
  onOpenJobs: () => void;
  onError: (message: string) => void;
}> = ({ project, link, onOpenEnvironment, onOpenJobs, onError }) => {
  const config: AutoFixTestsConfig = project.autoFixTests ?? DEFAULT_AUTO_FIX_TESTS_CONFIG;
  const state = project.autoFixTestsState ?? null;
  const environments = (project.deployConfig?.environments ?? []).filter((e) => e.name.trim().length > 0);
  const deployable = environments.filter((e) => !!e.command.trim());
  const readiness = autoFixTestsReadiness(project);
  const requestViewTask = useTodoStore((s) => s.requestViewTask);
  const [resetting, setResetting] = React.useState(false);

  const save = (change: Partial<Pick<AutoFixTestsConfig, 'enabled' | 'environmentId' | 'maxAttempts'>>) => {
    const api = serverBridge()?.deploy;
    if (!api?.setAutoFix) return Promise.reject(new Error('Not connected to the workspace'));
    return api.setAutoFix(project.id, change).then((updated) => useProjectStore.getState().applyProject(updated));
  };
  const saveQuietly = (change: Parameters<typeof save>[0]) => {
    save(change).catch((err: unknown) => onError(err instanceof Error ? err.message : 'Failed to update fix failed deploys'));
  };

  // Turning it on names an environment in the same write: the one deployed
  // after merging (that is the loop), else the one deploying the branch fixes
  // merge into, else the first that deploys.
  const toggle = (on: boolean) => {
    if (!on) return save({ enabled: false });
    const keep = config.environmentId && deployable.some((e) => e.id === config.environmentId) ? config.environmentId : null;
    const environmentId = keep
      ?? deployable.find((e) => e.id === project.autoDeploy?.environmentId)?.id
      ?? deployable.find((e) => e.branch === project.baseBranch)?.id
      ?? deployable[0]?.id
      ?? null;
    return save({ enabled: true, environmentId });
  };

  const startAgain = async () => {
    setResetting(true);
    try {
      const api = serverBridge()?.deploy;
      if (!api?.resetAutoFix) throw new Error('Not connected to the workspace');
      useProjectStore.getState().applyProject(await api.resetAutoFix(project.id));
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to start fix failed deploys again');
    } finally {
      setResetting(false);
    }
  };

  const noDeployable = deployable.length === 0;
  const actor = config.armedBy;

  // What stops a fix from shipping by itself. Not errors: without them the
  // fix job still runs, and a person merges or deploys it. Merging is Jobs
  // settings' (Merge when ready), so those gaps link there.
  const gaps: { text: string; inJobs: boolean }[] = [];
  if (readiness.state === 'ready') {
    // The loop's own fixes merge as the loop's (switching it on is the
    // consent) — only Merge when ready being off keeps them waiting.
    if (!link.autoMergeEnabled) {
      gaps.push({ text: 'Merge when ready is off — fixes wait for someone to merge them.', inJobs: true });
    }
    // A merged fix redeploys its environment at once — when that environment
    // deploys the branch fixes merge into.
    const env = readiness.environment;
    const ships = deployEnvironmentBranch(env, project);
    if (project.baseBranch && ships !== project.baseBranch) {
      gaps.push({ text: `${env.name} deploys ${ships}, but fixes merge into ${project.baseBranch} — merged fixes won’t redeploy it.`, inJobs: false });
    }
  }

  let problem: string | null = null;
  switch (readiness.state) {
    case 'no_environment': problem = 'Choose the environment whose failed deploys to fix.'; break;
    case 'environment_missing': problem = 'That environment was removed — choose another.'; break;
    case 'no_command': problem = `${readiness.environment.name} has no deploy command.`; break;
    case 'no_actor': problem = 'Switch it off and on again: fix jobs need someone to start as.'; break;
    default: break;
  }

  return (
    <>
      <AutoToggle
        title="Fix failed deploys"
        description={noDeployable
          ? 'Set up a deploy environment first.'
          : 'When a deploy fails — its tests or its deploy command — starts a job to fix it. The moment the fix merges, that environment deploys again, until it works.'}
        enabled={config.enabled}
        disabled={noDeployable && !config.enabled}
        label="Fix failed deploys"
        onToggle={toggle}
        onError={onError}
      />
      {config.enabled && (
        <div className="space-y-4 border-l border-slate-700/70 pl-4" data-testid="auto-fix-tests">
          <FormRow label="Environment" htmlFor="auto-fix-env">
            <Select
              id="auto-fix-env"
              value={config.environmentId ?? ''}
              onChange={(e) => saveQuietly({ environmentId: e.target.value || null })}
              className="w-full sm:w-72"
            >
              {!config.environmentId && <option value="">Choose an environment</option>}
              {config.environmentId && !environments.some((e) => e.id === config.environmentId) && (
                <option value={config.environmentId}>(removed environment)</option>
              )}
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}{env.branch ? ` · ${env.branch}` : ''}</option>
              ))}
            </Select>
          </FormRow>
          <FormRow
            label="Tries"
            htmlFor="auto-fix-tries"
            note="Fix jobs in a row before it stops. A successful deploy starts the count over."
          >
            <UnitField
              id="auto-fix-tries"
              min={1}
              max={MAX_AUTO_FIX_TESTS_ATTEMPTS}
              value={config.maxAttempts}
              onCommit={(n) => saveQuietly({ maxAttempts: n })}
            />
          </FormRow>
          {actor && <p className="text-xs text-slate-400">Fix tasks are filed as {actor.userName}; the jobs run as Fix failed deploys’ own.</p>}
          {problem && (
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-amber-200" role="status">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
              {problem}
              {readiness.state === 'no_command' && (
                <LinkButton onClick={() => onOpenEnvironment(readiness.environment.id)} className="!h-6">
                  Open {readiness.environment.name}
                </LinkButton>
              )}
            </p>
          )}
          {gaps.map((gap) => (
            <p key={gap.text} className="flex flex-wrap items-center gap-x-2 text-xs text-amber-200" role="status">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
              {gap.text}
              {gap.inJobs && <LinkButton onClick={onOpenJobs} className="!h-6">Open Jobs settings</LinkButton>}
            </p>
          ))}
          {state && state.environmentId === config.environmentId && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-300" data-testid="auto-fix-tests-state">
              {state.stoppedAt ? (
                <>
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-300" aria-hidden />
                  <span>Stopped: the deploy still failed after {state.attempts} fix job{state.attempts === 1 ? '' : 's'}.</span>
                  <LinkButton onClick={() => void startAgain()} disabled={resetting} className="!h-6">
                    {resetting ? <Loader className="h-3 w-3 animate-spin" aria-hidden /> : null}
                    Start again
                  </LinkButton>
                </>
              ) : state.attempts > 0 ? (
                <span>Fix {state.attempts} of {config.maxAttempts} started since the last successful deploy.</span>
              ) : null}
              {state.lastTodoId && (
                <LinkButton onClick={() => requestViewTask(state.lastTodoId!)} className="!h-6">Open latest fix</LinkButton>
              )}
              {state.lastError && <span className="basis-full text-rose-300" role="alert">{state.lastError}</span>}
            </div>
          )}
        </div>
      )}
    </>
  );
};

/**
 * What runs by itself around a deploy: ship what merged (Deploy after merging)
 * and fix a deploy that failed (Fix failed deploys). Lives in Deploy
 * settings, beside the environments both act on; the pull-request steps that
 * feed them (audit, merge) are Jobs settings' Automation card. Both read the
 * project's SAVED environments — the ones the workspace deploys — and save as
 * they change, apart from the page's Save bar. Needs a linked repository:
 * both start from merges.
 */
export const DeployAutomationSection: React.FC<{
  project: Project;
  onOpenGit: () => void;
  onOpenJobs: () => void;
  /** Select an environment in the Environments card above. */
  onOpenEnvironment: (environmentId: string) => void;
}> = ({ project, onOpenGit, onOpenJobs, onOpenEnvironment }) => {
  const { link, loading } = useProjectGithub(project.id);
  const [error, setError] = React.useState<string | null>(null);

  if (loading) {
    return (
      <SettingsSection title="Automation">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Loader className="h-4 w-4 animate-spin" /> Loading…
        </div>
      </SettingsSection>
    );
  }

  if (!link) {
    return (
      <SettingsSection title="Automation">
        <p className="text-sm text-slate-300">
          Deploying after merging and fixing failed deploys work on a linked GitHub repository.
        </p>
        <div>
          <LinkButton onClick={onOpenGit}>Link a repository</LinkButton>
        </div>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title="Automation">
      {error && <Said error={error} />}
      <DeployAfterMerging project={project} onOpenEnvironment={onOpenEnvironment} onError={setError} />
      <FixFailedDeploys
        project={project}
        link={link}
        onOpenEnvironment={onOpenEnvironment}
        onOpenJobs={onOpenJobs}
        onError={setError}
      />
    </SettingsSection>
  );
};
