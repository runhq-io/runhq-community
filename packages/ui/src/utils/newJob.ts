/**
 * The "New job" dialog's decisions, shared by the web's QuickTaskModal and the
 * app's New job dialog so the two start the same job from the same form:
 * what the filed task is called, whether it gets an
 * isolated branch, and the `jobs.create` payload. Pure — the forms own their
 * state and their stores.
 */
import type { NewJobCoderChoice, NewJobCoderOption, NewJobCoderOptions, TaskPlacement } from '@runhq/server-protocol';

/** The filed task's title: the seed's, else the description's first line (80 chars), else "Untitled". */
export function newJobTaskTitle(description: string, seedTitle?: string | null): string {
  const firstLine = description.trim().split('\n')[0] ?? '';
  const derived = firstLine.length > 80 ? firstLine.slice(0, 77) + '…' : firstLine;
  return seedTitle || derived || 'Untitled';
}

/** A project's todo channel, by the same predicate every todo surface uses. */
export function findTodoChannel<C extends { type?: string | null; name?: string | null }>(channels: readonly C[]): C | undefined {
  return channels.find((ch) => ch.type === 'todo' || ((!ch.type || ch.type === 'chat') && ch.name === 'todo'));
}

/**
 * Where a ticket filed for `projectId` goes: the project's ticket list when
 * this client holds it, else the project itself — the workspace then files it
 * in the project's list (making one if the project has none). Filing never
 * waits on this client knowing the list.
 */
export function ticketPlacement<C extends { id: string; type?: string | null; name?: string | null }>(
  projectId: string,
  channels: readonly C[],
): TaskPlacement {
  const list = findTodoChannel(channels);
  return list ? { channelId: list.id, projectId } : { projectId };
}

/**
 * Whether the job runs on an isolated branch. Only meaningful for a job filed
 * as a task on a project with a working folder; until the person touches the
 * checkbox (`choice` null) it follows the server's default, and it is forced
 * off while the project's repo is known NOT to be on GitHub (`branchAllowed`).
 */
export function resolveNewJobWorktree({
  choice,
  worktreeAvailable,
  defaultOn,
  branchAllowed,
}: {
  choice: boolean | null;
  worktreeAvailable: boolean;
  defaultOn: boolean;
  branchAllowed: boolean;
}): { useWorktree: boolean; effective: boolean } {
  const useWorktree = choice ?? (worktreeAvailable && defaultOn);
  return { useWorktree, effective: worktreeAvailable && branchAllowed && useWorktree };
}

export interface NewJobPayload {
  projectId: string;
  todoId?: string;
  command?: string;
  createBranch?: boolean;
  remoteBrowser?: boolean;
  coder?: NewJobCoderChoice;
}

/**
 * The `jobs.create` payload.
 *
 * The description goes as `command` ONLY when there is no backing task: a job
 * without one would otherwise start with an empty objective. With a task, its
 * description already is the seed, and a `command` would repeat it as a
 * "## Command" block. `createBranch` only with a task. No agent: the job runs the
 * built-in coder — the `coder` picked (Claude Code or Codex, and its model), else
 * Claude Code on its default.
 */
export function buildNewJobPayload({
  projectId,
  todoId,
  description,
  createBranch,
  remoteBrowser,
  coder,
}: {
  projectId: string;
  todoId: string | null | undefined;
  description: string;
  createBranch: boolean;
  remoteBrowser: boolean;
  coder?: NewJobCoderChoice | null;
}): NewJobPayload {
  const trimmed = description.trim();
  return {
    projectId,
    ...(todoId ? { todoId } : {}),
    ...(!todoId && trimmed ? { command: trimmed } : {}),
    ...(todoId && createBranch ? { createBranch: true } : {}),
    ...(remoteBrowser ? { remoteBrowser: true } : {}),
    ...(coder ? { coder } : {}),
  };
}

/** A model value that stands for the coder's own default: picked as no model at all. */
const DEFAULT_CODER_MODEL = 'default';

/** A coder pick as one string, for a `<select>`'s value: `kind:model`, `kind:default` for the coder's default. */
export function encodeCoderPick(choice: NewJobCoderChoice): string {
  return `${choice.kind}:${choice.model ?? DEFAULT_CODER_MODEL}`;
}

/** The pick an {@link encodeCoderPick} value stands for; null for anything else. Only the first `:` splits (a model id may hold one). */
export function decodeCoderPick(value: string): NewJobCoderChoice | null {
  const at = value.indexOf(':');
  if (at === -1) return null;
  const kind = value.slice(0, at);
  const model = value.slice(at + 1);
  if ((kind !== 'claude' && kind !== 'codex') || !model) return null;
  return { kind, model: model === DEFAULT_CODER_MODEL ? null : model };
}

/** A stored pick (a form draft), checked; null for anything that is not one. */
export function parseCoderPick(raw: unknown): NewJobCoderChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, model } = raw as { kind?: unknown; model?: unknown };
  if (kind !== 'claude' && kind !== 'codex') return null;
  if (model !== null && typeof model !== 'string') return null;
  return { kind, model: model && model !== DEFAULT_CODER_MODEL ? model : null };
}

/**
 * A coder's models as New job lists them: the CLI's own list, its default
 * first. A CLI that lists no `default` (or no models yet) still offers it —
 * starting on the coder's default never needs the list.
 */
export function coderModelChoices(option: NewJobCoderOption): Array<{ value: string; label: string }> {
  const listed = option.models.map((m) => ({ value: m.value, label: m.displayName || m.value }));
  return listed.some((m) => m.value === DEFAULT_CODER_MODEL) ? listed : [{ value: DEFAULT_CODER_MODEL, label: 'Default' }, ...listed];
}

/**
 * The pick New job shows: the one made in this form (`chosen`), else the
 * person's last, else Claude Code on its default — each only while the
 * workspace still offers it, so the form never shows a pick Start would refuse.
 */
export function resolveCoderPick(options: NewJobCoderOptions, chosen: NewJobCoderChoice | null): NewJobCoderChoice {
  const offered = (c: NewJobCoderChoice | null): c is NewJobCoderChoice => {
    if (!c) return false;
    const coder = options.coders.find((o) => o.kind === c.kind);
    return !!coder && (c.model === null || coder.models.some((m) => m.value === c.model));
  };
  if (offered(chosen)) return chosen;
  if (offered(options.last)) return options.last;
  return { kind: 'claude', model: null };
}
