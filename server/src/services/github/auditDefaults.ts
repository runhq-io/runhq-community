/**
 * What an "inherit" PR-audit setting actually resolves to on this server.
 *
 * Every PR-audit field in Server Settings is a nullable OVERRIDE: `null` means
 * "use the server's default". Two consumers need to agree on what that default
 * is — the audit wiring that builds the engine (`server.ts`), and the settings
 * UI, which used to render a bare "Server default" the owner had to guess at.
 * Both read the ladder from here so the label can never drift from the engine
 * that actually runs.
 *
 * The ladders, in the order they are applied:
 *
 *   engine  — ServerSettings.auditEngine → RUNHQ_AUDIT_ENGINE → 'auto'.
 *             'auto' resolves per audit (`resolveAutoAuditEngine`): Claude Code
 *             when the workspace is signed in to it — no per-audit charge — else
 *             the metered API call, so a workspace without a sign-in is still
 *             audited; on a plan without RunHQ AI, Codex when that is signed in.
 *   model   — ServerSettings.audit{Claude,Codex}Model → RUNHQ_AUDIT_CLI_MODEL →
 *             the per-CLI pin in `CliAuditEngine`. An explicitly EMPTY
 *             RUNHQ_AUDIT_CLI_MODEL is not "unset": it means "pass no --model
 *             and take whatever the CLI defaults to", which has no name the
 *             server can display, hence `null` rather than a string.
 *   effort  — ServerSettings.audit{Claude,Codex}ThinkingEffort → nothing. With
 *             no override the effort flag is simply not passed, so the CLI and
 *             model decide. That is why the resolved effort is always `null`
 *             here: reporting a guess would be reporting a fact the server does
 *             not have.
 */

import type { AuditEngineKind, ResolvedAuditDefaults } from '@runhq/server-protocol';
import type { CoderKind } from '../headlessCoder.js';
import {
  DEFAULT_CLAUDE_CLI_AUDIT_MODEL,
  DEFAULT_CODEX_CLI_AUDIT_MODEL,
} from './CliAuditEngine.js';

/** Engine used when neither the settings row nor RUNHQ_AUDIT_ENGINE names one. */
export const FALLBACK_AUDIT_ENGINE: AuditEngineKind = 'auto';

/** An engine that runs: what 'auto' becomes for one audit. */
export type ConcreteAuditEngineKind = Exclude<AuditEngineKind, 'auto'>;

/**
 * What an 'auto' audit runs on, read per audit so signing in (or out) or a
 * plan change applies to the next one without a settings change:
 *
 *   1. Claude Code when the workspace is signed in to it — no per-audit charge.
 *   2. Else the 'api' engine while it reaches RunHQ AI (`usesHostedAi`,
 *      `ModelRouter.usesHosted`): the metered review a workspace without a
 *      Claude sign-in has always had.
 *   3. Else — a plan without RunHQ AI — Codex when that is signed in: the same
 *      watchable terminal review Claude Code gives.
 *   4. Else 'api', which has nothing to answer on and fails the audit naming
 *      the sign-in that fixes it.
 */
export function resolveAutoAuditEngine(signedIn: Record<CoderKind, boolean>, usesHostedAi: boolean): ConcreteAuditEngineKind {
  if (signedIn.claude) return 'claude';
  if (usesHostedAi) return 'api';
  return signedIn.codex ? 'codex' : 'api';
}

/** The slice of server config the audit ladders read. */
export interface AuditDefaultsConfig {
  auditEngine?: AuditEngineKind;
  auditCliModel?: string | null;
}

/** Engine an audit uses when `ServerSettings.auditEngine` is null. */
export function resolveDefaultAuditEngine(config: AuditDefaultsConfig): AuditEngineKind {
  return config.auditEngine ?? FALLBACK_AUDIT_ENGINE;
}

/**
 * Model a CLI audit asks for when the per-CLI settings override is null.
 * `null` = no --model is passed and the CLI's own default applies.
 */
export function resolveDefaultCliAuditModel(
  kind: CoderKind,
  config: AuditDefaultsConfig,
): string | null {
  // Unset (undefined/null) means "we choose"; empty means "the CLI chooses".
  if (config.auditCliModel === undefined || config.auditCliModel === null) {
    return kind === 'codex' ? DEFAULT_CODEX_CLI_AUDIT_MODEL : DEFAULT_CLAUDE_CLI_AUDIT_MODEL;
  }
  return config.auditCliModel === '' ? null : config.auditCliModel;
}

/** Every inherit-fallback in one payload, for `GET /api/server-settings`. */
export function resolveAuditDefaults(config: AuditDefaultsConfig): ResolvedAuditDefaults {
  return {
    engine: resolveDefaultAuditEngine(config),
    claudeModel: resolveDefaultCliAuditModel('claude', config),
    codexModel: resolveDefaultCliAuditModel('codex', config),
    // No server-side effort default exists — the flag is omitted entirely when
    // the owner sets no override, leaving the choice to the CLI/model.
    claudeThinkingEffort: null,
    codexThinkingEffort: null,
  };
}
