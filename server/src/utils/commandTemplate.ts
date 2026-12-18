/**
 * Template variable resolution for agent startingCommand.
 *
 * Replaces {{VARIABLE_NAME}} placeholders with values from a context object.
 * Values can be plain strings (inserted as-is) or { value, escape: true }
 * for POSIX shell escaping.
 */

import { embedShellValue, quoteContextAt } from './shellQuoting.js';

export type TemplateValue = string | { value: string; escape: true };

export interface TemplateContext {
  [key: string]: TemplateValue;
}

// Re-exported from its shared home so existing importers (and the workflow
// engine's resolver) use one definition of shell escaping.
export { shellEscape } from './shellQuoting.js';

/**
 * Resolve {{VARIABLE}} placeholders in a command string.
 *
 * - Plain string values are inserted as-is (for safe identifiers like TASK_ID)
 * - { value, escape: true } values are shell-escaped before insertion
 * - Unrecognized {{VARIABLES}} are left as-is
 *
 * Escaping is aware of the quoting context the placeholder sits in, so
 * `claude {{ALL_TASK_DETAILS}}` and `claude '{{ALL_TASK_DETAILS}}'` both yield
 * one argv element holding the whole value. Always emitting a self-quoted
 * `shellEscape(value)` broke the second spelling: the author's quote and the
 * escaper's quote collapsed into an empty string, closing the run and letting
 * the rest of a multi-line value be word-split as bare shell.
 */
export function resolveCommandTemplate(command: string, context: TemplateContext): string {
  if (!command) return command;
  return command.replace(/\{\{(\w+)\}\}/g, (match, varName: string, offset: number) => {
    const entry = context[varName];
    if (entry === undefined) return match;
    if (typeof entry === 'string') return entry;
    return embedShellValue(entry.value, quoteContextAt(command, offset));
  });
}
