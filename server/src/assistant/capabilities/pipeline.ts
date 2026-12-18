/**
 * The one road every host capability call takes (spec, "How the agent gets
 * its tools", step 3): unattended gate → input parse → guards → run → for an
 * unattended turn: output parse (strip unknown, FAIL CLOSED) → row policy →
 * outsider framing. Attended results are returned as produced, as today —
 * but in development and tests they are parsed too, so schema drift is caught
 * before it ships (a mismatch is logged; under vitest it fails the call).
 */
import { UNATTENDED_TOOL_REFUSAL } from '@runhq/server-protocol';
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { ToolContext } from '../modules/types.js';
import { frameOutsider, OutsiderFramingError } from './outsider.js';
import { refusalResult } from './refusals.js';
import type { Capability } from './types.js';

const defaultLog = (message: string, detail?: unknown): void => console.error(`[capabilities] ${message}`, detail ?? '');

export async function invokeCapability(
  cap: Capability,
  input: Record<string, unknown>,
  ctx: ToolContext,
  log: (message: string, detail?: unknown) => void = defaultLog,
): Promise<ServerToolResult> {
  if (cap.execution.where !== 'host') throw new Error(`capability ${cap.id} runs in the browser, not here`);
  // The turn's tool list never offers a `never` capability to an unattended
  // turn, but a coder CLI resuming a session can replay the name — so the gate
  // is enforced here, on the call, too.
  if (ctx.unattended && cap.unattended === 'never') {
    return { ok: false, result: { error: UNATTENDED_TOOL_REFUSAL }, summary: `${cap.definition.label} needs a person` };
  }
  try {
    let args = input;
    if (cap.input) {
      const parsed = cap.input.safeParse(input);
      if (!parsed.success) {
        return refusalResult(cap.definition.label, { code: 'invalid_input', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') }, ctx.unattended);
      }
      args = parsed.data as Record<string, unknown>;
    }
    for (const guard of cap.guards) {
      const refusal = guard.check(ctx, args);
      if (refusal) return refusalResult(cap.definition.label, refusal, ctx.unattended);
    }
    const out = await cap.execution.run(args, ctx);
    if (!out.ok || !cap.output) return out;
    if (!ctx.unattended) {
      checkAttendedResult(cap, out.result, log);
      return out;
    }

    const parsed = cap.output.safeParse(out.result);
    if (!parsed.success) {
      log(`capability ${cap.id} returned a result its output schema rejects; withheld from an unattended turn`, parsed.error.issues);
      return refusalResult(cap.definition.label, { code: 'unavailable' }, true);
    }
    const kept = cap.withhold ? cap.withhold(parsed.data, ctx) : parsed.data;
    try {
      return { ...out, result: frameOutsider(kept, cap.outputSchema) };
    } catch (err) {
      if (!(err instanceof OutsiderFramingError)) throw err;
      log(`capability ${cap.id} produced a result its output schema cannot frame for an unattended turn`, err);
      return refusalResult(cap.definition.label, { code: 'unavailable' }, true);
    }
  } catch (err) {
    return { ok: false, result: { error: err instanceof Error ? err.message : String(err) }, summary: `${cap.name} failed` };
  }
}

/**
 * Spec: attended results are also parsed in development and tests, so schema
 * drift is caught before it ships. The result itself is never altered —
 * attended turns get it as produced; this only reports a mismatch (and under
 * vitest, throws so the test fails loudly).
 */
function checkAttendedResult(cap: Capability, result: unknown, log: (message: string, detail?: unknown) => void): void {
  if (process.env.NODE_ENV === 'production' || !cap.output) return;
  const parsed = cap.output.safeParse(result);
  if (parsed.success) return;
  const message = `capability ${cap.id} returned a result its output schema rejects (attended)`;
  log(message, parsed.error.issues);
  if (process.env.VITEST) throw new Error(`${message}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'result'}: ${i.message}`).join('; ')}`);
}
