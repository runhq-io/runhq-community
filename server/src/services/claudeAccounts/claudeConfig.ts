/**
 * Where a Claude CLI keeps a sign-in, and reading and writing it safely.
 *
 * A Claude "config dir" is what `CLAUDE_CONFIG_DIR` names (default
 * `~/.claude`): the credential is `<configDir>/.credentials.json`
 * (`{ claudeAiOauth: { accessToken, refreshToken, expiresAt, … } }`, 0600).
 * The global config — whose `oauthAccount` names the signed-in account — is
 * `<configDir>/.claude.json` when `CLAUDE_CONFIG_DIR` is set and
 * `~/.claude.json` when it is not (both verified on Claude Code 2.1.308).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomic } from '../../utils/writeFileAtomic.js';
import { accountHome } from '../../workflow/codexSession.js';

export interface ClaudeConfigLocation {
  /** The dir the credential lives in — what `CLAUDE_CONFIG_DIR` names. */
  configDir: string;
  /** The global config file holding `oauthAccount`. */
  globalConfigPath: string;
}

/** The workspace's own sign-in — the one every coder in it runs on. */
export function liveClaudeLocation(env: NodeJS.ProcessEnv = process.env): ClaudeConfigLocation {
  if (env.CLAUDE_CONFIG_DIR) {
    return { configDir: env.CLAUDE_CONFIG_DIR, globalConfigPath: path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') };
  }
  const home = env.HOME && env.HOME !== '/' ? env.HOME : accountHome();
  return { configDir: path.join(home, '.claude'), globalConfigPath: path.join(home, '.claude.json') };
}

/** A config dir named by `CLAUDE_CONFIG_DIR` — every pooled account's. */
export function configDirLocation(configDir: string): ClaudeConfigLocation {
  return { configDir, globalConfigPath: path.join(configDir, '.claude.json') };
}

export function credentialPath(location: ClaudeConfigLocation): string {
  return path.join(location.configDir, '.credentials.json');
}

/** The claude.ai plan sign-in a credential file holds. */
export interface ClaudePlanCredential {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms the access token stops working; null if the file does not say. */
  expiresAt: number | null;
  subscriptionType: string | null;
  rateLimitTier: string | null;
}

/** The raw credential file, or null when there is none. */
export function readCredentialBytes(location: ClaudeConfigLocation): Buffer | null {
  try {
    return fs.readFileSync(credentialPath(location));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** What a credential file says about a claude.ai plan sign-in; null when it holds none (absent, a Console key, unreadable). */
export function parsePlanCredential(bytes: Buffer | null): ClaudePlanCredential | null {
  if (!bytes) return null;
  try {
    const oauth = (JSON.parse(bytes.toString('utf8')) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth;
    if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) return null;
    return {
      accessToken: oauth.accessToken,
      refreshToken: typeof oauth.refreshToken === 'string' ? oauth.refreshToken : null,
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
      subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : null,
      rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : null,
    };
  } catch {
    return null;
  }
}

/**
 * Is this the CLI's mark of a sign-in Anthropic ended — a refresh token it
 * rejected (`invalid_grant`)? The CLI keeps the record and blanks its tokens
 * (`accessToken: ""`, `refreshToken: ""`, `expiresAt: 0`), and reads an empty
 * refresh token as "sign in again" (verified on 2.1.308). Not the same as no
 * sign-in: the account it belonged to is still named in the global config.
 */
export function isDeadPlanCredential(bytes: Buffer | null): boolean {
  if (!bytes) return false;
  try {
    const oauth = (JSON.parse(bytes.toString('utf8')) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth;
    return !!oauth && typeof oauth === 'object' && oauth.refreshToken === '';
  } catch {
    return false;
  }
}

export function readPlanCredential(location: ClaudeConfigLocation): ClaudePlanCredential | null {
  return parsePlanCredential(readCredentialBytes(location));
}

/** A cheap fingerprint of the credential file: changes on every rewrite (a refresh replaces the file). */
export function credentialSignature(location: ClaudeConfigLocation): string | null {
  try {
    const st = fs.statSync(credentialPath(location));
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

export function writeCredentialBytes(location: ClaudeConfigLocation, bytes: Buffer): void {
  fs.mkdirSync(location.configDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(credentialPath(location), bytes, 0o600);
}

/** The global config's `oauthAccount` record, or null. */
export function readOauthAccount(location: ClaudeConfigLocation): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(location.globalConfigPath, 'utf8')) as { oauthAccount?: unknown };
    return parsed.oauthAccount && typeof parsed.oauthAccount === 'object' ? (parsed.oauthAccount as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Set the global config's `oauthAccount`, leaving every other key as it is.
 * The caller holds the CLI's config lock; the CLI's own saves re-read the
 * file under that lock and merge onto it, so this survives them.
 */
export function writeOauthAccount(location: ClaudeConfigLocation, oauthAccount: Record<string, unknown>): void {
  let config: Record<string, unknown> = {};
  let mode = 0o600;
  try {
    const st = fs.statSync(location.globalConfigPath);
    mode = st.mode & 0o777;
    config = JSON.parse(fs.readFileSync(location.globalConfigPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    // No config yet is fine (a fresh workspace); an unreadable one is not ours to replace.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  config.oauthAccount = oauthAccount;
  writeFileAtomic(location.globalConfigPath, `${JSON.stringify(config, null, 2)}\n`, mode);
}

/** Empty the slot: the credential file removed (signed out, as the CLI leaves it). */
export function removeCredential(location: ClaudeConfigLocation): void {
  fs.rmSync(credentialPath(location), { force: true });
}

/** Drop `oauthAccount` from the global config, leaving everything else in it. */
export function clearOauthAccount(location: ClaudeConfigLocation): void {
  let config: Record<string, unknown>;
  let mode: number;
  try {
    mode = fs.statSync(location.globalConfigPath).mode & 0o777;
    config = JSON.parse(fs.readFileSync(location.globalConfigPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!('oauthAccount' in config)) return;
  delete config.oauthAccount;
  writeFileAtomic(location.globalConfigPath, `${JSON.stringify(config, null, 2)}\n`, mode);
}
