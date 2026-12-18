/**
 * Project settings › Deploy — the rules behind editing a project's deploy
 * environments, shared by the web's DeploySection and the app's native Deploy
 * settings so an environment added, reordered or checked on either is the same.
 *
 * Pure: no React, no transport. The environments are a draft the caller owns
 * until the project record is saved (`updateProject({ deployConfig })`); the
 * workspace server then trims the text, drops environments without a name and
 * keeps only a URL `normalizeDeployEnvUrl` accepts — which is why the checks
 * below name exactly those cases.
 */
import type { DeployAudit, DeployAuditKind, DeployConfig, DeployEnvironment, DeploySetupSuggestion } from '@runhq/server-protocol';
import { DEPLOY_ENV_COLOR_PRESETS, deployAuditPreset, normalizeDeployAuditSkillUrl, normalizeDeployAudits, normalizeDeployEnvUrl } from '@runhq/server-protocol';

/**
 * Mint an environment id. One minting rule for every path that creates an
 * environment (the settings editors, the web assistant's
 * `save_deploy_environments`), so an environment created by any of them is
 * indistinguishable in deploy history.
 */
export function newDeployEnvId(): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).slice(2, 18);
  return `denv_${rand}`;
}

/**
 * The default color of the environment at `index`: the preset palette cycled,
 * so each new environment's deploy badge is distinguishable out of the box.
 */
export function deployEnvDefaultColor(index: number): string {
  return DEPLOY_ENV_COLOR_PRESETS[index % DEPLOY_ENV_COLOR_PRESETS.length];
}

/** A new, empty environment, appended after `existingCount` others. */
export function blankDeployEnvironment(existingCount: number): DeployEnvironment {
  return {
    id: newDeployEnvId(),
    name: '',
    branch: '',
    testCommand: '',
    command: '',
    onDeploySuccess: 'none',
    color: deployEnvDefaultColor(existingCount),
  };
}

/**
 * The environments Auto-detect proposes, as rows to append after
 * `existingCount` others (never replacing what is configured) for the person
 * to review and save.
 */
export function deployEnvironmentsFromSuggestion(
  suggestion: DeploySetupSuggestion,
  existingCount: number,
): DeployEnvironment[] {
  return suggestion.environments.map((e, i) => ({
    id: newDeployEnvId(),
    name: e.name,
    branch: e.branch,
    testCommand: '',
    command: e.command,
    onDeploySuccess: 'none',
    color: deployEnvDefaultColor(existingCount + i),
  }));
}

/** No name: the workspace drops the environment on save. */
export function deployEnvNameMissing(env: DeployEnvironment): boolean {
  return env.name.trim().length === 0;
}

/** An entered URL the workspace would drop on save (it stores only what normalizeDeployEnvUrl accepts). */
export function deployEnvUrlInvalid(env: DeployEnvironment): boolean {
  return !!env.url?.trim() && normalizeDeployEnvUrl(env.url) === null;
}

/** Whether saving would drop or change something the person entered for this environment. */
export function deployEnvInvalid(env: DeployEnvironment): boolean {
  return deployEnvNameMissing(env) || deployEnvUrlInvalid(env);
}

/**
 * The environments in `orderedIds` order. An environment's position IS its
 * deploy priority: the server promotes tasks up from `merged` or any
 * lower-ranked environment, so reordering changes which supersedes which.
 */
export function reorderDeployEnvironments(
  environments: readonly DeployEnvironment[],
  orderedIds: readonly string[],
): DeployEnvironment[] {
  const byId = new Map(environments.map((env) => [env.id, env]));
  return orderedIds.map((id) => byId.get(id)).filter((env): env is DeployEnvironment => !!env);
}

/** Move one environment `delta` places (−1 up, +1 down); unchanged at either end. */
export function moveDeployEnvironment(
  environments: readonly DeployEnvironment[],
  id: string,
  delta: number,
): DeployEnvironment[] {
  const from = environments.findIndex((env) => env.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= environments.length) return [...environments];
  const next = [...environments];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Whether an edited list differs from what is stored — what makes the Save bar appear. */
export function deployEnvironmentsChanged(
  draft: readonly DeployEnvironment[],
  stored: readonly DeployEnvironment[] | null | undefined,
): boolean {
  return JSON.stringify(draft) !== JSON.stringify(stored ?? []);
}

/** The title of the task "Find & structure tests" files. */
export const STRUCTURE_TESTS_TASK_TITLE = 'Find and structure existing tests';

/**
 * The brief of the task "Find & structure tests" files: an agent finds the
 * project's tests and reorganizes them, to `expectedStructure` when the
 * maintainer described one, else to the stack's best practice — and makes the
 * suite's output machine-readable, so a failed deploy says which test broke.
 */
export function structureTestsTaskDescription(expectedStructure: string): string {
  const detail = expectedStructure.trim();
  return (
    'Find every existing test in this project and reorganize the suite into a clear, consistent structure.\n\n' +
    (detail
      ? `Target structure the maintainer expects:\n${detail}\n\n`
      : 'No specific structure was given — apply sensible best-practice conventions for this stack (consistent test-file naming, a coherent layout — colocated or a single tests/ tree, one test framework).\n\n') +
    'Also make the suite emit machine-readable output (e.g. a JUnit XML, TAP, or JSON reporter) with clear per-test names and error messages, so deploy-time test failures can be parsed reliably. Do not change product behavior.'
  );
}

// --- Audits ------------------------------------------------------------------

/** Mint an audit id — same shape as an environment's, so the server keeps it. */
export function newDeployAuditId(): string {
  return newDeployEnvId().replace(/^denv_/, 'daud_');
}

/**
 * A new audit of `kind`, filled from its generated preset (the instruction,
 * the skill it follows, what blocks) for the person to adjust: on for every
 * environment, ticked by default, reviewing what each deploy ships.
 */
export function blankDeployAudit(kind: DeployAuditKind): DeployAudit {
  const preset = deployAuditPreset(kind);
  return {
    id: newDeployAuditId(),
    name: preset.name,
    kind,
    instructions: preset.instructions,
    ...(preset.skillUrl ? { skillUrl: preset.skillUrl } : {}),
    scope: 'changes',
    blockAt: preset.blockAt,
    enabled: true,
    // An audit that blocks fixes what it blocks unless switched off.
    ...(preset.blockAt ? { fixFindings: true } : {}),
  };
}

/** No name. The workspace names a preset kind after its preset and drops a nameless custom audit, so the editor asks for one. */
export function deployAuditNameMissing(audit: DeployAudit): boolean {
  return audit.name.trim().length === 0;
}

/** Nothing to run — no instructions and no skill: the workspace drops it on save. */
export function deployAuditEmpty(audit: DeployAudit): boolean {
  return !audit.instructions.trim() && !audit.skillUrl?.trim();
}

/** An entered skill URL the workspace would drop on save (only https git URLs are kept). */
export function deployAuditSkillUrlInvalid(audit: DeployAudit): boolean {
  return !!audit.skillUrl?.trim() && normalizeDeployAuditSkillUrl(audit.skillUrl) === null;
}

/** Whether saving would drop or change something the person entered for this audit. */
export function deployAuditInvalid(audit: DeployAudit): boolean {
  return deployAuditNameMissing(audit) || deployAuditEmpty(audit) || deployAuditSkillUrlInvalid(audit);
}

/** What a save tells the person when the workspace server discarded their audits. */
export const DEPLOY_AUDITS_NOT_STORED_MESSAGE =
  "Audits were not saved: this workspace's server is an older version that does not support them. Your other changes were saved. Update the server, then save again.";

/**
 * Did the workspace server discard audits it should have kept? The client and
 * a workspace server update separately (a deploy skips machines with active
 * sessions), and an older server rewrites the deploy config to its environments
 * and answers success. So: anything a current server would keep
 * (`normalizeDeployAudits`), yet none came back.
 */
export function deployAuditsNotStored(sent: DeployConfig | null | undefined, stored: DeployConfig | null | undefined): boolean {
  if (stored?.audits?.length) return false;
  // No named environment left: the server clears the whole config, audits with it.
  const environmentIds = (sent?.environments ?? []).filter((env) => !deployEnvNameMissing(env)).map((env) => env.id);
  if (environmentIds.length === 0) return false;
  return normalizeDeployAudits(sent?.audits, environmentIds, newDeployAuditId).length > 0;
}
