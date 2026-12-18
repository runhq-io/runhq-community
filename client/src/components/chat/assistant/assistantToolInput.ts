/**
 * What every assistant client tool is (assistantClientTools.ts): the host it
 * acts through, the result it answers with, and the field-by-field checks its
 * input passes — the model's JSON is untrusted.
 */
import { useProjectStore } from '@runhq/ui';

/** What the executors need from the shell: the connected server and a way to push a URL. */
export interface AssistantToolHost {
  serverId: string;
  navigate: (path: string) => void;
}

/** What an executor resolves with: the action-log line, plus whatever the model should read back. */
export type AssistantToolResult = { summary: string } & Record<string, unknown>;

export type AssistantToolExecutor = (input: Record<string, unknown>, host: AssistantToolHost) => Promise<AssistantToolResult>;

export function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${key} is required`);
  return value.trim();
}

export function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * An optional list of non-empty strings.
 *
 * `undefined` and `[]` are kept apart deliberately: for `destinationIds`,
 * absent means "every connected destination" while an explicitly empty list is
 * a model that named none, and quietly turning the second into the first would
 * fan a post out to accounts nobody asked for.
 */
export function optionalStringList(input: Record<string, unknown>, key: string): string[] | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${key} must be a list of strings`);
  const list = value.map((v) => {
    if (typeof v !== 'string') throw new Error(`${key} must be a list of strings`);
    return v.trim();
  }).filter((v) => v.length > 0);
  return list;
}

export function requireBoolean(input: Record<string, unknown>, key: string): boolean {
  const value = input[key];
  if (typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
  return value;
}

/** A non-empty array of objects — the shape every "rows" input takes. */
export function requireRows(input: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = input[key];
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${key} must be a non-empty array`);
  return value.map((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${key}[${i}] must be an object`);
    return row as Record<string, unknown>;
  });
}

export function optionalNumber(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a number`);
  return value;
}

/** `null` clears, a finite number sets, anything else is refused; `undefined` = not mentioned. */
export function nullableNumber(input: Record<string, unknown>, key: string): number | null | undefined {
  return input[key] === null ? null : optionalNumber(input, key);
}

/** A value from a closed list, or a message naming the list. */
export function requireEnum<T extends string>(input: Record<string, unknown>, key: string, values: readonly T[]): T {
  const value = input[key];
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new Error(`${key} must be one of: ${values.join(', ')}`);
  }
  return value as T;
}

/** A whole number ≥ 1 — a pull request number. */
export function requirePositiveInteger(input: Record<string, unknown>, key: string): number {
  const value = input[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function requireProject(projectId: string): { id: string; name: string } {
  const project = useProjectStore.getState().projects.get(projectId);
  if (!project) throw new Error(`No project with id ${projectId} — call get_workspace_overview for the real ids`);
  return { id: project.id, name: project.name };
}
