/**
 * Test support: a {@link ModelProvider} a test scripts, for suites that
 * assert what a feature ASKS the model (role, caller, system and user text,
 * the answer tool, maxTokens, the attribution `context`…) and what it does
 * with the answer or the failure.
 *
 * It is the edition-neutral contract only — no transport. What a particular
 * provider puts on the wire (RunHQ's hosted proxy, an owner's own key) is
 * that provider's own suite.
 *
 *   const model = new RecordingModel(() => ({ ok: true }));      // every call answers this
 *   model.answerNext('fix login', new ModelCallError(...));       // then these, first in, first out
 *   await feature.run({ model });
 *   expect(model.structuredCalls()[0]!.tool.name).toBe('submit_x');
 *
 * An answer is a string (a text call's), an object (a structured call's
 * tool input) or an Error, which the call throws as it is — a
 * {@link ModelCallError} is how a provider says it got no answer. An answer
 * the contract does not allow (an object for a text call, empty text, a
 * call nothing was scripted for) throws a plain `Error` naming the scripting
 * mistake, so it cannot pass for a provider failure.
 */
import { ModelRouter } from './ModelRouter.js';
import { ModelCallError, type ModelCall, type ModelProvider, type ModelProviderId, type StructuredModelCall } from './ModelProvider.js';
import type { CoderKind } from '../headlessCoder.js';

/** A call as the provider received it, tagged with which method it came through. */
export type RecordedModelCall = (ModelCall & { kind: 'text' }) | (StructuredModelCall & { kind: 'structured' });

export type ModelAnswer = string | Record<string, unknown> | Error;

/** Decides the answer to a call nothing was queued for. */
export type ModelResponder = (call: RecordedModelCall) => ModelAnswer | Promise<ModelAnswer>;

export class RecordingModel implements ModelProvider {
  /** Every call, in the order received (recorded before it is answered). */
  readonly calls: RecordedModelCall[] = [];
  readonly id: ModelProviderId;
  private readonly queued: ModelAnswer[] = [];

  /**
   * `respond` answers every call nothing was queued for; absent, such a call
   * is a scripting mistake. `id` is the provider the double stands in for
   * (`claude-code` unless a test needs another).
   */
  constructor(private readonly respond?: ModelResponder, options: { id?: ModelProviderId } = {}) {
    this.id = options.id ?? 'claude-code';
  }

  /** Records each call and forwards it to `provider` (a real one, in a live test). */
  static over(provider: ModelProvider): RecordingModel {
    return new RecordingModel((call) => {
      const { kind, ...rest } = call;
      return kind === 'structured' ? provider.structured(rest as StructuredModelCall) : provider.text(rest);
    }, { id: provider.id });
  }

  /** Answers for the next calls, consumed in order before `respond` is asked. */
  answerNext(...answers: ModelAnswer[]): this {
    this.queued.push(...answers);
    return this;
  }

  textCalls(): ModelCall[] {
    return this.calls.filter((c): c is ModelCall & { kind: 'text' } => c.kind === 'text');
  }

  structuredCalls(): StructuredModelCall[] {
    return this.calls.filter((c): c is StructuredModelCall & { kind: 'structured' } => c.kind === 'structured');
  }

  async text(call: ModelCall): Promise<string> {
    const answer = await this.answer({ ...call, kind: 'text' });
    if (typeof answer !== 'string' || !answer.trim()) {
      throw new Error(`RecordingModel: ${call.caller} made a text call; script a non-empty string (or an Error), not ${JSON.stringify(answer)}`);
    }
    return answer;
  }

  async structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    const answer = await this.answer({ ...call, kind: 'structured' });
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      throw new Error(`RecordingModel: ${call.caller} made a structured call (${call.tool.name}); script its tool input as an object (or an Error), not ${JSON.stringify(answer)}`);
    }
    return answer;
  }

  private async answer(call: RecordedModelCall): Promise<string | Record<string, unknown>> {
    this.calls.push(call);
    let answer: ModelAnswer;
    if (this.queued.length > 0) answer = this.queued.shift()!;
    else if (this.respond) answer = await this.respond(call);
    else throw new Error(`RecordingModel: no answer scripted for ${call.caller}'s ${call.kind} call`);
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

/**
 * The server's model (`RouteDeps.serverModel`) as server.ts wires it, with
 * `hosted` as the edition's own provider and no coder signed in: every call
 * goes to `hosted` while `hostedAi` says the plan has it (default: always);
 * when it says `false`, nothing can answer, as on a server with no AI.
 */
export function modelRouterOver(hosted: ModelProvider, opts: { hostedAi?: () => boolean | null } = {}): ModelRouter {
  const notSignedIn = (kind: CoderKind): ModelProvider => {
    const refuse = async (): Promise<never> => { throw new ModelCallError(`${kind} is not signed in`, 'sign_in', null); };
    return { id: kind === 'claude' ? 'claude-code' : 'codex', text: refuse, structured: refuse };
  };
  return new ModelRouter({
    hosted,
    coders: { claude: notSignedIn('claude'), codex: notSignedIn('codex') },
    hostedAi: opts.hostedAi ?? (() => true),
    noteRefusedForPlan: () => {},
    signedIn: () => false,
    preferredCoder: () => 'claude',
    onOwnComputer: false,
  });
}
