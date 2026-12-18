/**
 * The PR-audit selects in Server Settings, and the labels their "inherit"
 * option carries.
 *
 * Every audit field is a nullable override whose empty value means "use the
 * server's default". Rendering that as a bare "Server default" told an owner
 * nothing about what an audit would actually run — the point of the setting is
 * cost and model choice, and both were invisible until an audit had already
 * happened. The server now reports what each inherit falls back to
 * (`ResolvedAuditDefaults`, from `GET /api/server-settings`), and these helpers
 * fold that into the option's own text.
 *
 * A server that predates the payload sends nothing; the helpers then return the
 * original labels rather than inventing a value.
 */

import { AUDIT_CLAUDE_MODELS, CURRENT_AUDIT_CLAUDE_MODELS } from '@runhq/server-protocol';
import type {
  AuditClaudeModel,
  AuditClaudeThinkingEffort,
  AuditCodexModel,
  AuditCodexThinkingEffort,
  AuditEngineKind,
  ResolvedAuditDefaults,
} from '@runhq/server-protocol';

/** A selectable option: the stored value plus the i18n key that names it. */
export interface AuditSelectOption<TValue extends string> {
  value: TValue;
  labelKey: string;
}

/** i18n key naming every Claude model an audit setting can hold. */
const AUDIT_CLAUDE_MODEL_LABEL_KEYS: Record<AuditClaudeModel, string> = {
  'claude-fable-5-2': 'auditModelClaudeFable52',
  'claude-opus-5-5': 'auditModelClaudeOpus55',
  'claude-sonnet-5-5': 'auditModelClaudeSonnet55',
  'claude-fable-5-1': 'auditModelClaudeFable51',
  'claude-fable-5': 'auditModelClaudeFable5',
  'claude-opus-4-8': 'auditModelClaudeOpus48',
  'claude-sonnet-4-6': 'auditModelClaudeSonnet46',
};

const claudeModelOption = (value: AuditClaudeModel): AuditSelectOption<AuditClaudeModel> => ({
  value,
  labelKey: AUDIT_CLAUDE_MODEL_LABEL_KEYS[value],
});

/**
 * Every Claude model with a name — current and earlier generations — so an
 * inherited default (RUNHQ_AUDIT_CLI_MODEL, or the built-in one) is named even
 * when it is not one the menu offers.
 */
export const AUDIT_CLAUDE_MODEL_OPTIONS: AuditSelectOption<AuditClaudeModel>[] =
  AUDIT_CLAUDE_MODELS.map(claudeModelOption);

/**
 * The Claude model menu: the current generation, plus the server's saved
 * choice when that is an earlier model — so the select still shows what audits
 * run, rather than a blank or a value it silently changed.
 */
export function auditClaudeModelMenu(selected: AuditClaudeModel | null): AuditSelectOption<AuditClaudeModel>[] {
  const current = CURRENT_AUDIT_CLAUDE_MODELS.map(claudeModelOption);
  return selected && !(CURRENT_AUDIT_CLAUDE_MODELS as readonly string[]).includes(selected)
    ? [...current, claudeModelOption(selected)]
    : current;
}

export const AUDIT_CODEX_MODEL_OPTIONS: AuditSelectOption<AuditCodexModel>[] = [
  { value: 'gpt-5.5', labelKey: 'auditModelCodexGpt55' },
  { value: 'gpt-5.6-sol', labelKey: 'auditModelCodexGpt56' },
];

export const AUDIT_CLAUDE_EFFORT_OPTIONS: AuditSelectOption<AuditClaudeThinkingEffort>[] = [
  { value: 'low', labelKey: 'auditEffortLow' },
  { value: 'medium', labelKey: 'auditEffortMedium' },
  { value: 'high', labelKey: 'auditEffortHigh' },
  { value: 'xhigh', labelKey: 'auditEffortXHigh' },
  { value: 'max', labelKey: 'auditEffortMax' },
];

export const AUDIT_CODEX_EFFORT_OPTIONS: AuditSelectOption<AuditCodexThinkingEffort>[] = [
  { value: 'low', labelKey: 'auditEffortLow' },
  { value: 'medium', labelKey: 'auditEffortMedium' },
  { value: 'high', labelKey: 'auditEffortHigh' },
  { value: 'xhigh', labelKey: 'auditEffortXHigh' },
];

/** i18n key naming each engine, shared by the select's options and its label. */
export const AUDIT_ENGINE_LABEL_KEYS: Record<AuditEngineKind, string> = {
  auto: 'auditEngineAuto',
  claude: 'auditEngineClaude',
  codex: 'auditEngineCodex',
  api: 'auditEngineApi',
};

/** The `t` shape these helpers need — narrow on purpose, so they stay testable. */
export type TranslateFn = (key: string, vars?: Record<string, unknown>) => string;

/**
 * Name a resolved value. Known ids get their translated label; anything else
 * (a model pinned fleet-wide through RUNHQ_AUDIT_CLI_MODEL that this build has
 * no option for) is shown verbatim, which beats hiding it.
 */
function describeValue(t: TranslateFn, value: string, options: AuditSelectOption<string>[]): string {
  const option = options.find((o) => o.value === value);
  return option ? t(option.labelKey) : value;
}

/** Label for the audit-engine select's inherit option. */
export function auditEngineDefaultLabel(t: TranslateFn, defaults: ResolvedAuditDefaults | null): string {
  if (!defaults) return t('auditEngineDefault');
  // An engine this build has no name for (a newer server) is still shown, by
  // its wire value — better a raw 'gpt-cli' than a label that says nothing.
  const labelKey = AUDIT_ENGINE_LABEL_KEYS[defaults.engine];
  return t('auditEngineDefaultWith', { value: labelKey ? t(labelKey) : defaults.engine });
}

/**
 * Label for a CLI model select's inherit option. A `null` resolved model means
 * the deployment passes no `--model` at all, so the CLI picks — there is no
 * name to show and the plain label stands.
 */
export function auditModelDefaultLabel(
  t: TranslateFn,
  resolved: string | null | undefined,
  options: AuditSelectOption<string>[],
): string {
  if (!resolved) return t('auditModelDefault');
  return t('auditModelDefaultWith', { value: describeValue(t, resolved, options) });
}

/**
 * Label for a thinking-effort select's inherit option. Resolves to `null` on
 * every server today — no effort flag is passed unless an owner sets one — so
 * this normally renders the honest "CLI default". It names a value the moment
 * the server starts reporting one.
 */
export function auditEffortDefaultLabel(
  t: TranslateFn,
  resolved: string | null | undefined,
  options: AuditSelectOption<string>[],
): string {
  if (!resolved) return t('auditEffortDefault');
  return t('auditEffortDefaultWith', { value: describeValue(t, resolved, options) });
}
