/**
 * What a project's coder gateway
 * makes of a coder CLI's launch. Pure: the settings in, the environment and
 * flags out. `CoderGateways` reads the settings; every surface that starts a
 * coder for the project applies what this returns.
 *
 * Claude Code takes a gateway through its documented variables:
 *
 *   ANTHROPIC_BASE_URL     where its model calls go (LiteLLM, a Bedrock or Vertex gateway)
 *   ANTHROPIC_AUTH_TOKEN   the gateway's token, sent as the bearer — required: without one the CLI would
 *                          send its own claude.ai sign-in to the gateway
 *   ANTHROPIC_MODEL        the model, when the gateway names models its own way
 *
 * Codex takes a gateway as a model provider: the same `model_providers.<id>`
 * table a person writes in `~/.codex/config.toml`, given as `-c` overrides on
 * the process (codex's per-invocation config layer) so nothing is written into
 * the account's config.toml, the sign-in in `$CODEX_HOME` is untouched, and
 * the threads still land in the account's rollout tree where the server finds
 * them. The key is not on argv: the provider names an environment variable
 * (`env_key`) and the key rides in the environment. An endpoint with no key
 * (Ollama on this computer) has no `env_key`. Codex speaks the Responses API
 * to providers (`wire_api = "responses"`; codex-cli 0.174 refuses "chat"), which
 * Ollama, vLLM, LM Studio and LiteLLM serve at `/v1/responses`.
 */

/** A Claude Code gateway, as launched: with its token. */
export interface ClaudeGatewayLaunch {
  baseUrl: string;
  authToken: string;
  model: string | null;
}

/** A Codex model provider, as launched: with its key when it has one. */
export interface CodexGatewayLaunch {
  baseUrl: string;
  apiKey: string | null;
  model: string;
}

/** A project's coder gateways, as launched. A coder with none runs on its own sign-in, exactly as without this. */
export interface CoderGatewayLaunch {
  claude?: ClaudeGatewayLaunch;
  codex?: CodexGatewayLaunch;
}

/** The `model_providers` id the overrides define. */
export const CODEX_GATEWAY_PROVIDER_ID = 'runhq_gateway';
/** The variable the Codex provider's key rides in (`env_key`). */
export const CODEX_GATEWAY_KEY_ENV = 'RUNHQ_CODEX_GATEWAY_KEY';

/** The environment a Claude Code run takes the gateway from. */
export function claudeGatewayEnv(gateway: ClaudeGatewayLaunch | undefined): Record<string, string> {
  if (!gateway) return {};
  return {
    ANTHROPIC_BASE_URL: gateway.baseUrl,
    ANTHROPIC_AUTH_TOKEN: gateway.authToken,
    ...(gateway.model ? { ANTHROPIC_MODEL: gateway.model } : {}),
  };
}

/**
 * `-c` overrides that make codex answer on the gateway. Values are TOML basic
 * strings, which share JSON's quoting and escapes (`headlessCoder.ts`
 * codexTomlString), so a quote in a URL cannot break the override.
 */
export function codexGatewayConfigArgs(gateway: CodexGatewayLaunch | undefined): string[] {
  if (!gateway) return [];
  const q = (v: string): string => JSON.stringify(v);
  const table = [
    `name=${q('RunHQ project gateway')}`,
    `base_url=${q(gateway.baseUrl)}`,
    `wire_api=${q('responses')}`,
    ...(gateway.apiKey ? [`env_key=${q(CODEX_GATEWAY_KEY_ENV)}`] : []),
  ].join(',');
  return [
    '-c', `model_providers.${CODEX_GATEWAY_PROVIDER_ID}={${table}}`,
    '-c', `model_provider=${q(CODEX_GATEWAY_PROVIDER_ID)}`,
    '-c', `model=${q(gateway.model)}`,
  ];
}

/** The environment a Codex run reads the gateway's key from (`env_key`). */
export function codexGatewayEnv(gateway: CodexGatewayLaunch | undefined): Record<string, string> {
  return gateway?.apiKey ? { [CODEX_GATEWAY_KEY_ENV]: gateway.apiKey } : {};
}

/**
 * What a job's shell (and its chat-owned coders, which share its env) adds
 * for the project's gateways: Claude's variables and Codex's key. Codex's
 * provider itself is flags, which the launching surface adds
 * ({@link codexGatewayConfigArgs}).
 */
export function coderGatewayJobEnv(launch: CoderGatewayLaunch): Record<string, string> {
  return { ...claudeGatewayEnv(launch.claude), ...codexGatewayEnv(launch.codex) };
}
