/**
 * ModelRouter — picks the provider for each of the server's own model calls,
 * and says what state that leaves the workspace in.
 *
 * The rule, read fresh on every call:
 *
 *   0. The owner mapped the call's role (or the default) to a model of a
 *      provider they configured (their own key or endpoint:
 *      `byo/ConfiguredModels.ts`) → that model. The owner's explicit choice,
 *      paid on their own account; it is never left for a later rule, so a
 *      model that cannot do a call is a named failure (`unsupported`), not a
 *      silent spend elsewhere.
 *   1. The owner's plan includes RunHQ AI (or the cloud API has not said
 *      otherwise yet) and a cloud API is configured → `runhq-hosted`.
 *   2. Otherwise the coder CLI signed in on this computer: the one the
 *      workspace's jobs run on first, else the other.
 *   3. Otherwise nothing can answer: `NoModelProviderError`, and
 *      `status().unavailableReason` names it for the client.
 *
 * With nothing configured (or no `configured` source at all) rule 0 never
 * applies and the order is exactly rules 1–3. An edition with no hosted
 * provider (`hosted: null`: RunHQ Community, a server with no cloud API)
 * never reaches rule 1; it needs no entitlement hooks either.
 *
 * A plan WITHOUT RunHQ AI never reaches rule 1, so RunHQ Free spends nothing
 * of RunHQ's. The cloud API enforces that on its side regardless (attack
 * vector A2); when it refuses a hosted call for the plan, the router records
 * it and answers the same call on rule 2, so a downgrade costs no failed call.
 *
 * "Signed in" here is the CLI's own credential on this computer — the
 * owner's sign-in. The RunHQ pool is RunHQ's keys and does not count.
 */
import type { ServerAiStatus } from '@runhq/server-protocol';
import type { CoderKind } from '../headlessCoder.js';
import {
  ModelCallError,
  NoModelProviderError,
  type ModelCall,
  type ModelProvider,
  type ModelRole,
  type ServerModel,
  type StructuredModelCall,
} from './ModelProvider.js';

/**
 * The owner's configured providers, as the router reads them
 * (`byo/ConfiguredModels.ts`). Injected: the router knows no adapter.
 */
export interface ConfiguredModelSource {
  /** The configured model answering `role`, bound to it; null when none is mapped to it. */
  forRole(role: ModelRole): ModelProvider | null;
  /** What is mapped and what the mapped models cannot do. */
  status(): Pick<ServerAiStatus, 'configured' | 'roles' | 'capabilityIssues'>;
}

export interface ModelRouterDeps {
  /** The hosted provider; null on a server with no cloud API (and in an edition without one). */
  hosted: ModelProvider | null;
  coders: Record<CoderKind, ModelProvider>;
  /** Providers the owner configured; absent: none can be (rule 0 never applies). */
  configured?: ConfiguredModelSource | null;
  /** `OwnerAiEntitlement.hostedAi`. Absent: never said (null) — what a server without a cloud API has. */
  hostedAi?: () => boolean | null;
  /** `OwnerAiEntitlement.noteRefusedForPlan`. Absent: nothing to note (only a hosted refusal calls it). */
  noteRefusedForPlan?: () => void;
  /** Whether `kind`'s own account is signed in on this computer (its credential file; not the RunHQ pool). */
  signedIn: (kind: CoderKind) => boolean;
  /** The coder the workspace's jobs run on: tried first. */
  preferredCoder: () => CoderKind;
  /**
   * This workspace runs on someone's own computer (byod/hostIdentity.ts
   * isByodHost — the signal preview/EdgeAccess.ts fails closed on). There the
   * sign-in is its owner's until the cloud says the plan has RunHQ AI.
   */
  onOwnComputer: boolean;
  log?: (level: 'warn' | 'error', message: string) => void;
}

const OTHER: Record<CoderKind, CoderKind> = { claude: 'codex', codex: 'claude' };

export class ModelRouter implements ServerModel {
  constructor(private readonly deps: ModelRouterDeps) {}

  /** Whether calls go to RunHQ's proxy: there is one, and the owner's plan has not been said to lack RunHQ AI. */
  usesHosted(): boolean {
    return this.deps.hosted !== null && this.hostedAi() !== false;
  }

  private hostedAi(): boolean | null {
    return this.deps.hostedAi ? this.deps.hostedAi() : null;
  }

  /** The signed-in coder the server's calls run on when they do not go to RunHQ; null when neither is. */
  signedInCoder(): CoderKind | null {
    const first = this.deps.preferredCoder();
    return [first, OTHER[first]].find((kind) => this.deps.signedIn(kind)) ?? null;
  }

  /** The provider for `role`. Throws `NoModelProviderError` when nothing can answer. */
  provider(role: ModelRole): ModelProvider {
    const configured = this.deps.configured?.forRole(role);
    if (configured) return configured;
    if (this.usesHosted()) return this.deps.hosted!;
    const coder = this.signedInCoder();
    if (!coder) {
      throw this.deps.configured
        ? new NoModelProviderError('Add a model provider in Settings › AI, or sign in to Claude Code or Codex on this computer.')
        : new NoModelProviderError();
    }
    return this.deps.coders[coder];
  }

  /** The state for the client (`InfoResponse.serverAi`). */
  status(): ServerAiStatus {
    const base = this.baseStatus();
    if (!this.deps.configured) return base;
    const configured = this.deps.configured.status();
    // What answers the roles not mapped elsewhere: the configured default when there is one.
    if (configured.configured) {
      const { unavailableReason: _none, ...rest } = base;
      return { ...rest, ...configured, provider: configured.configured.kind };
    }
    return { ...base, ...configured };
  }

  private baseStatus(): ServerAiStatus {
    const hostedAi = this.hostedAi();
    // The sign-in on a computer whose plan has no RunHQ AI is its owner's (A5).
    // A plan not heard yet (before the first cloud answer, an older cloud API,
    // a failed plan read) is taken for one on an owner's own computer — the
    // only place RunHQ Free runs: a member must not get an account onto it in
    // that window. Where calls RUN is not decided here (`usesHosted`).
    const coderSignInOwnerOnly = hostedAi === false || (hostedAi === null && this.deps.onOwnComputer);
    if (this.usesHosted()) return { provider: 'runhq-hosted', hostedAi, coderSignInOwnerOnly };
    const coder = this.signedInCoder();
    if (coder) return { provider: this.deps.coders[coder].id, hostedAi, coderSignInOwnerOnly };
    return { provider: null, unavailableReason: 'coder_sign_in_required', hostedAi, coderSignInOwnerOnly };
  }

  text(call: ModelCall): Promise<string> {
    return this.route(call, (provider) => provider.text(call));
  }

  structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    return this.route(call, (provider) => provider.structured(call));
  }

  private async route<T>(call: ModelCall, ask: (provider: ModelProvider) => Promise<T>): Promise<T> {
    const first = this.provider(call.role);
    try {
      try {
        return await ask(first);
      } catch (err) {
        if (!(err instanceof ModelCallError && err.failure === 'plan' && first === this.deps.hosted)) throw err;
        // The plan has no RunHQ AI and this server had not heard yet. Never
        // hosted again until the API says otherwise; this call moves over now.
        this.deps.noteRefusedForPlan?.();
        return await ask(this.provider(call.role));
      }
    } catch (err) {
      // Nothing to answer is a state (`status()`), not an event: it is not logged per call.
      if (!(err instanceof NoModelProviderError)) this.logFailure(call, err);
      throw err;
    }
  }

  private logFailure(call: ModelCall, err: unknown): void {
    const log = this.deps.log ?? ((level, message) => console[level](message));
    if (!(err instanceof ModelCallError)) return log('warn', `[ServerAi] ${call.caller} failed: ${err instanceof Error ? err.message : String(err)}`);
    const upstream = err.upstream ? ` (${err.upstream.status}${err.upstream.code ? ` ${err.upstream.code}` : ''})` : '';
    // A refusal for money needs a person; everything else may be a blip.
    log(err.failure === 'billing' || err.failure === 'sign_in' ? 'error' : 'warn', `[ServerAi] ${call.caller} via ${err.provider ?? 'no provider'} — ${err.failure}${upstream}: ${err.message}`);
  }
}
