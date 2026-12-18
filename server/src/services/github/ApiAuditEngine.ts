/**
 * The ORIGINAL audit engine: one structured model call, no terminal.
 *
 * This is the code path every audit ran on before the CLI engine existed, moved
 * out of `PrAuditService`. It asks the server's model
 * (`modelProvider/ModelRouter.ts`): on a plan with RunHQ AI that is the metered
 * proxy — each run spends the server owner's AI credits, so the default 'auto'
 * engine uses it only when the workspace is not signed in to Claude Code (see
 * `resolveAutoAuditEngine`) — and on a plan without it, the coder the owner
 * signed in on this computer, headless.
 *
 * Safe for an untrusted pull request on either: the model gets the patch in
 * its prompt and has no tools (the coder provider runs isolated).
 */

import { ModelCallError, type ServerModel } from '../modelProvider/ModelProvider.js';
import {
  AUDIT_SYSTEM_PROMPT,
  AUDIT_TOOL,
  buildAuditUserPrompt,
  sanitizeAuditFindings,
  type AuditEngine,
  type AuditFindings,
  type AuditRunInput,
} from './auditEngine.js';

/**
 * Sonnet 5.5: a stronger reviewer than Sonnet 4.6, which flagged issues that
 * were not issues, and cheaper per token ($2/$10 vs $3/$15 per MTok).
 */
export const API_AUDIT_MODEL = 'claude-sonnet-5-5';
const AUDIT_TIMEOUT_MS = 120_000;

export interface ApiAuditEngineDeps {
  /** The server's model (`ModelRouter`). Null disables this engine. */
  model: ServerModel | null;
}

export class ApiAuditEngine implements AuditEngine {
  readonly model = API_AUDIT_MODEL;

  constructor(private deps: ApiAuditEngineDeps) {}

  assertAvailable(): void {
    if (!this.deps.model) throw new Error('AI audit is not available: no AI is configured');
  }

  async run({ pr, patch }: AuditRunInput): Promise<AuditFindings> {
    this.assertAvailable();
    try {
      return sanitizeAuditFindings(await this.deps.model!.structured({
        role: 'analysis',
        caller: 'PR Audit',
        system: AUDIT_SYSTEM_PROMPT,
        user: buildAuditUserPrompt(pr, patch),
        tool: AUDIT_TOOL,
        maxTokens: 4096,
        model: API_AUDIT_MODEL,
        timeoutMs: AUDIT_TIMEOUT_MS,
      }));
    } catch (err) {
      if (!(err instanceof ModelCallError) || err.failure === 'no_provider') throw err;
      throw new Error(`Audit model call failed: ${err.message}`);
    }
  }
}
