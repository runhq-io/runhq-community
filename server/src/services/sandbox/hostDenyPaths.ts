/**
 * Host paths a confined agent must never read, whatever else is bound into its
 * sandbox: credentials kept in
 * HOME, OS keychains, browser profiles (cookies = logged-in sessions), and the
 * RunHQ data dir (owner token, database, secrets vault, other jobs' homes).
 *
 * These complement the per-project deny globs (`.env*`, sandboxDenyMasks.ts),
 * which mask secrets INSIDE the project tree.
 *
 * Every backend enforces the same list:
 *   - bubblewrap binds only what a run needs, so HOME and the data dir are
 *     absent by construction; the masks here cover the cases where a bound
 *     root CONTAINS a denied path (a project folder that is HOME itself, an
 *     allowlisted parent dir, a project inside the data dir).
 *   - Seatbelt starts from "read everything" (macOS needs it to run anything),
 *     so it denies each of these explicitly (seatbeltProfile.ts).
 */
import * as path from 'node:path';

/** HOME-relative credential stores. Directories unless noted. */
export const HOME_CREDENTIAL_PATHS: readonly string[] = Object.freeze([
  '.ssh',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.config/gh',
  '.config/hub',
  '.config/glab-cli',
  '.config/op', // 1Password CLI
  '.gnupg',
  '.password-store',
  '.kube',
  '.docker', // config.json holds registry auths
  '.netrc', // file
  '.git-credentials', // file
  '.npmrc', // file: may hold _authToken
  '.pypirc', // file
  '.cargo/credentials.toml', // file
  '.cargo/credentials', // file
  '.gem/credentials', // file
  '.terraform.d/credentials.tfrc.json', // file
  '.vault-token', // file
]);

/** HOME-relative OS keychain / keyring stores. */
export const HOME_KEYCHAIN_PATHS: readonly string[] = Object.freeze([
  'Library/Keychains', // macOS login keychain
  '.local/share/keyrings', // GNOME Keyring
  '.local/share/kwalletd', // KWallet
  '.kde/share/apps/kwallet',
]);

/** HOME-relative browser profiles (cookies, saved passwords, sessions). */
export const HOME_BROWSER_PROFILE_PATHS: readonly string[] = Object.freeze([
  '.mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.config/vivaldi',
  '.config/opera',
  'snap/firefox',
  'snap/chromium',
  '.var/app/org.mozilla.firefox',
  '.var/app/com.google.Chrome',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Arc',
  'Library/Safari',
  'Library/Cookies',
]);

/** Absolute system-wide credential locations. */
export const SYSTEM_CREDENTIAL_PATHS: readonly string[] = Object.freeze([
  '/Library/Keychains',
  '/etc/ssh', // host private keys
]);

export interface HostDenyInputs {
  /** HOME of the account the server runs as (the owner's, on a laptop). */
  home: string;
  /** RunHQ's data dir (owner token, DB, secrets vault, coder homes, sessions). */
  dataDir?: string;
  /** Extra absolute paths the composition root adds. */
  extra?: readonly string[];
}

/** The absolute deny list for one host, shortest first, deduplicated. */
export function hostDenyPaths(inputs: HostDenyInputs): string[] {
  const home = path.resolve(inputs.home);
  const out = new Set<string>();
  for (const rel of [...HOME_CREDENTIAL_PATHS, ...HOME_KEYCHAIN_PATHS, ...HOME_BROWSER_PROFILE_PATHS]) {
    out.add(path.join(home, rel));
  }
  for (const abs of SYSTEM_CREDENTIAL_PATHS) out.add(abs);
  if (inputs.dataDir) out.add(path.resolve(inputs.dataDir));
  for (const abs of inputs.extra ?? []) if (path.isAbsolute(abs)) out.add(path.resolve(abs));
  return [...out].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** `child` is `parent` or lies under it (lexically). */
export function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
