/**
 * Adding or editing ONE deploy environment, the way every non-form writer does
 * it — the assistant (`add_deploy_environment` / `update_deploy_environment`,
 * assistant/modules/deploy.ts) and a job's coder (`runhq deploy env add` /
 * `runhq deploy env update`, http/routes/jobDeploy.ts). One copy,
 * so the two cannot drift:
 *
 *  - {@link readEnvironmentFields}: the fields a call names, validated and
 *    trimmed; absent when not passed, so "keep" and "clear" differ.
 *  - {@link newEnvironment}: a new environment from those fields, as the
 *    settings editor would add it (fresh id, next color preset, base branch,
 *    no test phase and `none` on success unless named).
 *  - {@link applyEnvironmentUpdate}: the environment with only those fields
 *    changed; an empty `testCommand` / `url` / `branch` clears it, stored as the
 *    settings form stores it (absent, or blank for branch).
 *  - {@link environmentView}: an environment as a model or a coder reads it —
 *    its whole configuration, blank branch resolved to what it ships.
 *  - {@link diffEnvironment}: each field before and after, for the change log
 *    and the diff a coder prints.
 *  - {@link deployRecordView}: a past deploy as a model or a coder reads it.
 *
 * The stored list still goes through TankService's sanitizer on save
 * (`PATCH /tanks/:id` and the assistant share it), so what this hands back is
 * exactly what the settings page would have stored.
 */
import {
  DEPLOY_ENVIRONMENT_FIELDS, DEPLOY_ENV_COLOR_PRESETS, DEPLOY_SUCCESS_ACTIONS, deployEnvironmentBranch, normalizeDeployEnvUrl,
  normalizeDeploySuccessAction,
  type DeployEnvironment, type DeployEnvironmentField, type DeployRecord, type DeployEnvironmentFieldChange, type DeploySuccessAction,
} from '@runhq/server-protocol';
import { ids } from '@runhq/server-shared';

/** The fields a single-environment edit may set (color is the settings page's alone). */
export const EDITABLE_ENVIRONMENT_FIELDS = ['name', 'branch', 'command', 'testCommand', 'url', 'onDeploySuccess'] as const;
export type EditableEnvironmentField = (typeof EDITABLE_ENVIRONMENT_FIELDS)[number];

export type EnvironmentFields = Partial<Pick<DeployEnvironment, EditableEnvironmentField>>;

/**
 * The environment fields `input` names, validated and trimmed — absent when not passed, so an update can tell "keep"
 * from "clear" (an empty `testCommand`, `url` or `branch`). The refusal sentence when one is malformed: a name or
 * command cannot be blank, and a URL the settings page would reject (`normalizeDeployEnvUrl`) is refused rather than
 * silently dropped.
 */
export function readEnvironmentFields(input: Record<string, unknown>): EnvironmentFields | string {
  const fields: EnvironmentFields = {};
  for (const key of ['name', 'branch', 'command', 'testCommand', 'url'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return `${key} must be a string`;
    fields[key] = value.trim();
  }
  if (fields.name === '') return 'name cannot be empty';
  if (fields.command === '') return 'command cannot be empty';
  if (fields.url) {
    const url = normalizeDeployEnvUrl(fields.url);
    if (!url) return `url must be an http(s) site address, not "${fields.url}"`;
    fields.url = url;
  }
  if (input.onDeploySuccess !== undefined) {
    if (!DEPLOY_SUCCESS_ACTIONS.includes(input.onDeploySuccess as DeploySuccessAction)) {
      return `onDeploySuccess must be one of ${DEPLOY_SUCCESS_ACTIONS.join(' | ')}`;
    }
    fields.onDeploySuccess = input.onDeploySuccess as DeploySuccessAction;
  }
  return fields;
}

/**
 * A new environment for a project that has `current`, from the fields `input` names — or the refusal sentence. Name
 * and command are required; the rest default as the settings editor's "Add environment" does: the base branch, no test
 * phase, `none` on success, and the next color preset so it is told apart at once. A name another environment already
 * has (case-insensitive) is refused: every writer but the form names environments by name, and two of one name are
 * ambiguous to all of them.
 */
export function newEnvironment(input: Record<string, unknown>, current: readonly DeployEnvironment[]): DeployEnvironment | string {
  const fields = readEnvironmentFields(input);
  if (typeof fields === 'string') return fields;
  if (fields.name === undefined) return 'name is required';
  if (fields.command === undefined) return 'command is required';
  const name = fields.name;
  const taken = current.find((e) => e.name.trim().toLowerCase() === name.toLowerCase());
  if (taken) return `An environment named "${taken.name}" already exists (id ${taken.id}): change it instead of adding another`;
  return {
    id: ids.deployEnv(),
    name,
    branch: fields.branch ?? '',
    command: fields.command,
    ...(fields.testCommand ? { testCommand: fields.testCommand } : {}),
    onDeploySuccess: fields.onDeploySuccess ?? 'none',
    color: DEPLOY_ENV_COLOR_PRESETS[current.length % DEPLOY_ENV_COLOR_PRESETS.length],
    ...(fields.url ? { url: fields.url } : {}),
  };
}

/** `existing` with only `fields` changed. Everything else — its id, color, the other fields — is kept. */
export function applyEnvironmentUpdate(existing: DeployEnvironment, fields: EnvironmentFields): DeployEnvironment {
  const { testCommand, url, ...rest } = fields;
  const updated: DeployEnvironment = { ...existing, ...rest };
  // Empty clears an optional field: stored as absent, as the editor stores it.
  if (testCommand !== undefined) {
    if (testCommand) updated.testCommand = testCommand;
    else delete updated.testCommand;
  }
  if (url !== undefined) {
    if (url) updated.url = url;
    else delete updated.url;
  }
  return updated;
}

/** One environment as a model or a coder reads it: its whole configuration, with blank branch resolved to what it ships. */
export function environmentView(env: DeployEnvironment, project: { baseBranch?: string | null } | null | undefined) {
  return {
    id: env.id,
    name: env.name,
    branch: env.branch,
    deploysBranch: deployEnvironmentBranch(env, project),
    command: env.command,
    testCommand: env.testCommand || null,
    url: env.url ?? null,
    // Normalized, not the literal: config written before `onDeploySuccess` existed carries only the legacy flag.
    onDeploySuccess: normalizeDeploySuccessAction(env),
  };
}
export type EnvironmentView = ReturnType<typeof environmentView>;

/** A field's value as a change record holds it: null for empty / absent. */
function fieldValue(env: DeployEnvironment, field: DeployEnvironmentField): string | null {
  if (field === 'onDeploySuccess') return normalizeDeploySuccessAction(env);
  const value = env[field];
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Each field that differs between `before` and `after`, in DEPLOY_ENVIRONMENT_FIELDS order. A missing side (an added
 * or removed environment) counts as every field empty, so the record lists every field the environment had.
 */
export function diffEnvironment(before: DeployEnvironment | null, after: DeployEnvironment | null): DeployEnvironmentFieldChange[] {
  const changes: DeployEnvironmentFieldChange[] = [];
  for (const field of DEPLOY_ENVIRONMENT_FIELDS) {
    const b = before ? fieldValue(before, field) : null;
    const a = after ? fieldValue(after, field) : null;
    if (b !== a) changes.push({ field, before: b, after: a });
  }
  return changes;
}

/**
 * The environment `ref` names: its id, else its name (case-insensitive, exact). The refusal sentence when none or
 * several do — a name two environments share is ambiguous, and the ids say which.
 */
export function findEnvironment(environments: readonly DeployEnvironment[], ref: string): DeployEnvironment | string {
  const wanted = ref.trim();
  if (!wanted) return 'name an environment by its id or its name, as `runhq deploy envs` lists them';
  const byId = environments.find((e) => e.id === wanted);
  if (byId) return byId;
  const byName = environments.filter((e) => e.name.toLowerCase() === wanted.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) return `${byName.length} environments are named "${wanted}": name one by its id (${byName.map((e) => e.id).join(', ')})`;
  const known = environments.length ? environments.map((e) => `${e.name} (${e.id})`).join(', ') : 'none are set up';
  return `No deploy environment "${wanted}" in this project. Its environments: ${known}`;
}

/**
 * A deploy as a model or a coder reads it: what happened, where, when and which commit — never the command or the
 * captured log tails, which can carry secrets and are the Deploy tab's to show.
 */
export function deployRecordView(r: DeployRecord) {
  return {
    id: r.id,
    environmentId: r.environmentId,
    environmentName: r.environmentName,
    branch: r.branch,
    outcome: r.outcome,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt ?? null,
    commitSha: r.commitSha ?? null,
    testOutcome: r.testOutcome ?? null,
  };
}
