/**
 * Tells the usage ledger what launched a Claude Code process, and for a job's
 * coder which job its model calls are for.
 *
 * Claude Code sends every `ANTHROPIC_CUSTOM_HEADERS` line (`Name: value`, one
 * per line) on every Messages call, and every subagent it spawns inherits its
 * environment. Through the RunHQ pool the RunHQ cloud API reads them into the
 * usage ledger, so the cloud's usage reports and Settings › Usage can say
 * which feature, ticket, job, project and person used the tokens. Same header names as the AI proxy's (claudeProxyHeaders.ts).
 *
 * Every Claude Code process this server launches says what launched it
 * (`X-Call-Source`, one of {@link CALL_SOURCES}); a job's coder (terminal or
 * chat-owned) also names its job.
 *
 * The headers are labels, not credentials: the BE bills the server its
 * credential names, keeps `X-User-Id` only for a member of that server, and
 * never forwards them to Anthropic. A coder signed in to its own Claude account
 * sends them to Anthropic, which ignores unknown headers.
 */

/**
 * What launched a Claude Code process — the `X-Call-Source` value. Ids match
 * the BE's id rule (`^[a-zA-Z0-9_-]{1,128}$`).
 */
export const CALL_SOURCES = [
  /** A job's coder: its terminal `claude`, its chat-owned process, and a chat or take-over attached to a job. */
  'job',
  /** A Claude Code chat (or a terminal's conversation taken over into one) in a channel with no job. */
  'chat',
  /** A side question asked beside a running chat (`openSide`): a throwaway fork of that conversation. */
  'side_question',
  /** The room assistant's turns (assistant/engines/ClaudeSessionEngine.ts). */
  'assistant',
  /** A pull request's AI audit on the coder CLI (github/CliAuditEngine.ts): watchable, headless or confined. */
  'pr_audit',
  /** A deploy audit's inline review of the checkout about to ship (deployAudits/DeployAuditRunner.ts). */
  'deploy_audit',
  /** The AI preview-command setup: proposing a project's setup/start commands (prPreview/proposePreviewCommands.ts). */
  'preview_setup',
  /** The CLI's model list, read after an install or update (claudeSessions/claudeCliUpdater.ts). Sends no turn. */
  'cli_model_probe',
  /** One of the server's own questions answered on the coder CLI: a name, a summary, a screen, a setup proposal (modelProvider/CoderModelProvider.ts). */
  'server_feature',
  /** A workspace terminal that is not a job's: whatever a person runs there. */
  'terminal',
] as const;
export type CallSource = (typeof CALL_SOURCES)[number];

const CALL_SOURCE_HEADER = 'X-Call-Source';

/**
 * An `ANTHROPIC_CUSTOM_HEADERS` value: `inherited`'s lines with `headers`
 * appended, minus every inherited line whose name is in `replacing`
 * (case-insensitive; by default the names `headers` sets).
 */
export function mergeCustomHeaders(
  inherited: string | undefined,
  headers: ReadonlyArray<readonly [string, string]>,
  replacing: Iterable<string> = headers.map(([name]) => name),
): string {
  const replaced = new Set([...replacing].map((n) => n.toLowerCase()));
  const kept = (inherited ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !replaced.has(line.slice(0, line.indexOf(':')).trim().toLowerCase()));
  return [...kept, ...headers.map(([name, value]) => `${name}: ${value}`)].join('\n');
}

/**
 * `ANTHROPIC_CUSTOM_HEADERS` for a Claude Code process `source` launches: the
 * value it would otherwise have (`inherited`) with `X-Call-Source` set. Every
 * other header is kept — a job's chat process carries its job's.
 */
export function callSourceEnv(source: CallSource, inherited: string | undefined): { ANTHROPIC_CUSTOM_HEADERS: string } {
  return { ANTHROPIC_CUSTOM_HEADERS: mergeCustomHeaders(inherited, [[CALL_SOURCE_HEADER, source]]) };
}

/** The job fields attribution reads. */
export interface AttributedJob {
  id: string;
  /** The ticket the job works on (the cloud task id), when it has one. */
  todoId?: string | null;
  projectId?: string | null;
  name?: string | null;
  /** Who started the job; else whose it is. */
  startedByUserId?: string | null;
  ownerUserId?: string | null;
}

const HEADER_NAMES = [CALL_SOURCE_HEADER, 'X-Task-Id', 'X-Task-Label', 'X-Job-Id', 'X-Project-Id', 'X-User-Id'] as const;
/** The BE's own id rule (usageAttribution.ts); anything else would be dropped there. */
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const LABEL_MAX_LEN = 512;

const id = (value: string | null | undefined): string | null => (value && ID_PATTERN.test(value) ? value : null);

/** The attribution headers for a job's model calls. */
export function jobAttributionHeaders(job: AttributedJob): Array<[string, string]> {
  const headers: Array<[string, string]> = [[CALL_SOURCE_HEADER, 'job' satisfies CallSource]];
  const add = (name: (typeof HEADER_NAMES)[number], value: string | null) => {
    if (value) headers.push([name, value]);
  };
  // The ticket groups every job run for it; a job with no ticket is its own unit of work.
  add('X-Task-Id', id(job.todoId) ?? id(job.id));
  // Headers are ASCII: the label travels URL-encoded, as on the AI proxy.
  add('X-Task-Label', job.name?.trim() ? encodeURIComponent(job.name.trim()).slice(0, LABEL_MAX_LEN) : null);
  add('X-Job-Id', id(job.id));
  add('X-Project-Id', id(job.projectId));
  add('X-User-Id', id(job.startedByUserId) ?? id(job.ownerUserId));
  return headers;
}

/**
 * `ANTHROPIC_CUSTOM_HEADERS` for a job's coder: whatever the workspace already
 * sends (its own value of the variable), with these headers in place of any of
 * the same name — and of any attribution header the job does not set, so no
 * other job's ticket or project rides along.
 */
export function coderUsageAttributionEnv(job: AttributedJob, inherited: string | undefined): { ANTHROPIC_CUSTOM_HEADERS: string } {
  return { ANTHROPIC_CUSTOM_HEADERS: mergeCustomHeaders(inherited, jobAttributionHeaders(job), HEADER_NAMES) };
}
