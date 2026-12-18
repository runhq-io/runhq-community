/**
 * setSecretTool — design-loop tool for storing a project Secret Variable.
 *
 * Real users paste credentials straight into chat ("password: hunter2 …")
 * despite every instruction not to. Before this tool the design loop's only
 * move was to (a) echo the value back in a "please add these secrets" table —
 * spreading the credential further — and (b) make the user re-enter, in
 * Project Settings, a value the platform already had in the transcript. In a
 * live E2E run the agent replied with the WordPress password verbatim plus
 * a `| base64` recipe for the user to run by hand.
 *
 * With `set_secret` the agent stores the user-provided value directly into
 * the project's Secret Variables (the same `.env` Project Settings writes)
 * and references it as `{{secret.NAME}}` — no echo, no manual step.
 *
 * Security posture:
 *   - The tool only STORES; it never reads a value back, and its result never
 *     contains the value.
 *   - Prompt-side contract (see TEMPLATE_EDITOR_PROMPT): only values the user
 *     explicitly provided in the conversation (or trivially derived from
 *     them, e.g. base64 of user:password for Basic auth) may be stored.
 *   - Overwriting an existing name requires an explicit `overwrite: true`,
 *     so a confused agent cannot silently clobber a working credential.
 *   - Graph-editing power is a superset of this tool's power (an agent that
 *     can edit nodes can already point them anywhere), so this adds UX, not
 *     new attack surface.
 */

import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AdditionalTool } from '../agent/types.js';
import type { SecretVar } from '../services/secrets/EnvSecretsStore.js';

export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

/** Hard cap — a "secret" larger than this is almost certainly a paste error. */
export const MAX_SECRET_VALUE_LENGTH = 16 * 1024;

export interface SetSecretToolDeps {
  /** Read the project's current Secret Variables. May throw (e.g. no project folder). */
  read: () => SecretVar[];
  /** Persist the full replacement list. May throw. */
  replace: (vars: SecretVar[]) => void;
}

export const setSecretToolDefinition: Tool = {
  name: 'set_secret',
  description:
    'Store a project Secret Variable (NAME=value) so workflow nodes can reference it as ' +
    '`{{secret.NAME}}`. Use ONLY for ' +
    'values the user explicitly provided in this conversation (e.g. they pasted a password or ' +
    'API token into chat) or values mechanically derived from those (e.g. the base64 of ' +
    '"user:password" for HTTP Basic auth). NEVER invent, guess, or fetch a value. Prefer ' +
    'REUSING an existing secret name from <environment_context> when it is the same ' +
    'credential — do not create a duplicate under a new name. Changing an EXISTING secret ' +
    'requires `overwrite: true`, and only when the user explicitly asked to update that ' +
    'credential. Never repeat the value back in chat after storing it. For HTTP Basic auth, ' +
    'do NOT compute base64 yourself (error-prone): pass `value` as the raw "username:password" ' +
    'string with `encoding: "base64"` — the server encodes it before storing, so the stored ' +
    'secret drops straight into an `Authorization: "Basic {{secret.NAME}}"` header.',
  input_schema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Secret Variable name, UPPER_SNAKE_CASE ([A-Z_][A-Z0-9_]*), e.g. WP_PASSWORD.',
      },
      value: {
        type: 'string',
        description: 'The secret value exactly as the user provided (or derived). Never echoed back.',
      },
      encoding: {
        type: 'string',
        enum: ['base64'],
        description: 'Optional server-side transform applied before storing. "base64" encodes the value (UTF-8 → base64) — use for Basic-auth "user:password" pairs so you never hand-compute base64.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Required (true) to change a secret that already exists. Default false.',
      },
    },
    required: ['name', 'value'],
  },
};

export function buildSetSecretTool(deps: SetSecretToolDeps): AdditionalTool {
  return {
    definition: setSecretToolDefinition,
    handle: async (input: Record<string, unknown>): Promise<ToolResult> => {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const rawValue = typeof input.value === 'string' ? input.value : '';
      const overwrite = input.overwrite === true;
      const encoding = input.encoding;

      if (encoding !== undefined && encoding !== 'base64') {
        return { success: false, error: `set_secret: unsupported encoding "${String(encoding)}" — only "base64" is supported` };
      }
      const value = encoding === 'base64' && rawValue
        ? Buffer.from(rawValue, 'utf8').toString('base64')
        : rawValue;

      if (!SECRET_NAME_RE.test(name)) {
        return {
          success: false,
          error: `set_secret: invalid name "${name}" — must be UPPER_SNAKE_CASE matching [A-Z_][A-Z0-9_]*`,
        };
      }
      if (!value) {
        return { success: false, error: 'set_secret: value must be a non-empty string' };
      }
      if (value.length > MAX_SECRET_VALUE_LENGTH) {
        return {
          success: false,
          error: `set_secret: value exceeds ${MAX_SECRET_VALUE_LENGTH} chars — this does not look like a credential`,
        };
      }

      let existing: SecretVar[];
      try {
        existing = deps.read();
      } catch (err) {
        return {
          success: false,
          error:
            'set_secret: this job has no project secrets store ' +
            `(${(err as Error).message}). Ask the user to add the Secret Variable in Project Settings instead.`,
        };
      }

      const already = existing.find(v => v.name === name);
      if (already && !overwrite) {
        return {
          success: false,
          error:
            `set_secret: "${name}" already exists. If it is the SAME credential, just reference ` +
            `{{secret.${name}}} — no store needed. Pass overwrite:true ONLY if the user explicitly ` +
            'asked to update its value.',
        };
      }

      try {
        const next = already
          ? existing.map(v => (v.name === name ? { name, value } : v))
          : [...existing, { name, value }];
        deps.replace(next);
      } catch (err) {
        return { success: false, error: `set_secret: failed to persist — ${(err as Error).message}` };
      }

      const names = (already ? existing : [...existing, { name, value: '' }]).map(v => v.name).sort();
      return {
        success: true,
        output:
          `Stored Secret Variable ${name}${already ? ' (overwrote existing value)' : ''}. ` +
          `Reference it as {{secret.${name}}}. Project secrets now: ${names.join(', ')}. ` +
          'Do not repeat the raw value in chat.',
      };
    },
  };
}
