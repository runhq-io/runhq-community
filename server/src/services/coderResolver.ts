/**
 * Which coder CLI kinds this workspace can drive, and whether each is signed
 * in. Shared by the assistant's agent picker and the AI preview-command setup,
 * so every feature agrees on which CLI account does the work.
 *
 * A coder is "logged in" iff its CLI's OAuth credential file exists under the
 * account home — claude → .claude/.credentials.json, codex → .codex/auth.json
 * (canonical paths from coderHome.ts) — or while the RunHQ pool runs it:
 * Claude Code then runs on the gateway keys RunHQ writes into its
 * settings.json (`RunhqInference`), has no credentials file, and is signed in
 * all the same (`claude auth status` says so); Codex likewise on the `runhq`
 * model provider in its config.toml, with no auth.json (codexGateway.ts). The home is resolved defensively because
 * the server process can inherit a broken HOME (see headlessCoder.subscriptionEnv).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import { CODER_KIND_LABEL } from '@runhq/server-protocol';
import type { CoderKind } from './headlessCoder.js';

export interface CoderResolverDeps {
  /** Account home; defaults to the repaired HOME (broken '/' → os.userInfo()). */
  home?: () => string;
  /** Existence check seam for tests. */
  fileExists?: (path: string) => boolean;
  /** Whether the RunHQ pool is live (`RunhqInference.isLive`): Claude Code is then signed in through its gateway. */
  claudeGatewayLive?: () => boolean;
  /** Whether Codex runs on the RunHQ pool (`RunhqInference.isCodexLive`): it is then signed in through its gateway. */
  codexGatewayLive?: () => boolean;
}

export function coderKindFor(starterTemplate: string | null | undefined): CoderKind {
  return starterTemplate === 'codex' ? 'codex' : 'claude';
}

/** Is `starterTemplate` a coder template we can drive? */
export function isCoderTemplate(starterTemplate: string | null | undefined): boolean {
  return !!starterTemplate && (starterTemplate.startsWith('claude-code') || starterTemplate === 'codex');
}

function defaultHome(): string {
  const h = process.env.HOME;
  if (h && h !== '/') return h;
  try { return os.userInfo().homedir; } catch { return '/root'; }
}

const CRED_REL: Record<CoderKind, string> = {
  claude: '.claude/.credentials.json',
  codex: '.codex/auth.json',
};

const fileExists = (p: string): boolean => { try { return fs.existsSync(p); } catch { return false; } };

/** Whether `kind`'s account is signed in on this machine: its credentials file exists in the account home. */
export function isCoderLoggedIn(kind: CoderKind, home: () => string = defaultHome, exists: (path: string) => boolean = fileExists): boolean {
  return exists(`${home()}/${CRED_REL[kind]}`);
}

export function makeCoderResolver(deps: CoderResolverDeps = {}) {
  const home = deps.home ?? defaultHome;
  const exists = deps.fileExists ?? fileExists;

  const gatewayLive: Record<CoderKind, () => boolean> = {
    claude: deps.claudeGatewayLive ?? (() => false),
    codex: deps.codexGatewayLive ?? (() => false),
  };

  const isLoggedIn = (kind: CoderKind): boolean => gatewayLive[kind]() || isCoderLoggedIn(kind, home, exists);

  /**
   * The two CLI kinds `runHeadlessCoder` supports, each with its login state
   * — deliberately independent of agent entities: login is a per-KIND
   * credential file, not a per-agent property, so this returns both kinds
   * even for a project with zero coder agents. Used by the AI
   * preview-command-setup picker, which offers kinds, not agent entities.
   */
  const listKinds = (): Array<{ kind: CoderKind; label: string; loggedIn: boolean }> =>
    (['claude', 'codex'] as CoderKind[]).map((kind) => ({ kind, label: CODER_KIND_LABEL[kind], loggedIn: isLoggedIn(kind) }));

  return { isLoggedIn, listKinds };
}
