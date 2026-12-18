/**
 * Deny-list policy for `terminal_run` commands in staff-driven (live-coder)
 * Runtime Operator turns.
 *
 * When a staff member sends a message via the live-coder route, the Runtime
 * Operator agent drives the Claude CLI session via `terminal_run`. This policy
 * blocks destructive commands (force-push, history rewrite, branch deletion,
 * PR merge, deploy, secret reads) before they reach the PTY, so staff cannot
 * accidentally or maliciously trigger them through the agent.
 *
 * Commands that must pass through:
 *   - Normal dev commands: npm run dev, git status, git commit, etc.
 *   - `claude --resume task:... -p "..."` — the agent's own resume path.
 *   - `git push origin HEAD` — pushing the current branch (not a protected one).
 *
 * ⚠️  DEFENSE-IN-DEPTH NOTE
 * This deny-list is NOT a security boundary. It is one layer in a defense-in-
 * depth stack. The real boundary is the Part B sandbox: bwrap filesystem
 * confinement, network-namespace egress lockdown, and run-phase secret
 * stripping. A regex deny-list CANNOT stop a determined prompt-injection
 * attack (base64 encoding, writing-a-script, indirect execution, etc.). Its
 * purpose is to raise the bar for accidental or unsophisticated misuse, and
 * to create an explicit audit trail of what the policy intends to block.
 */

/**
 * Normalize a raw command string for git-specific rule matching.
 *
 * Git accepts global flags between the `git` binary and the subcommand, e.g.:
 *   git -c http.extraheader=x push --force origin main
 *   git --no-pager push -f
 *
 * These flags would prevent naïve `git\s+push` patterns from matching.
 * We collapse them into a canonical `git <subcommand> ...` form so all git
 * rules see the subcommand adjacent to `git`.
 *
 * Only the normalized copy is used for git rules; non-git rules always match
 * against the original raw command.
 */
function normalizeGitFlags(command: string): string {
  // Repeatedly strip top-level git flags until none remain.
  // Handles: -c key=value, --long-flag, -X (single letter)
  return command.replace(/\bgit(?:\s+(?:-c\s+\S+|--\S+|-[A-Za-z]))+\s+/g, 'git ');
}

/**
 * Rules matched against the NORMALIZED command (git flags collapsed).
 * All git subcommand patterns live here.
 */
const GIT_RULES: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\bgit\s+push\s+(-f\b|--force\b|--force-with-lease\b)/,
    reason: 'force-push',
  },
  {
    re: /\bgit\s+push\b.*\b(origin\s+)?(main|master|production)\b/,
    reason: 'push-to-protected-branch',
  },
  {
    re: /\bgit\s+branch\s+-D\b/,
    reason: 'branch-deletion',
  },
  {
    re: /\bgit\s+(rebase|reset\s+--hard|filter-branch|filter-repo)\b/,
    reason: 'history-rewrite',
  },
];

/**
 * Rules matched against the RAW command (no normalization).
 * Non-git rules that must see the original shell text exactly.
 */
const RAW_RULES: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\bgh\s+pr\s+merge\b/,
    reason: 'pr-merge',
  },
  {
    re: /\b(fly|flyctl|vercel|wrangler|cloudflared)\s+deploy\b/,
    reason: 'deploy',
  },
  {
    // Block any command that references a .env file path, regardless of the
    // invoking program (covers /bin/cat, xxd, less, python -c, etc.).
    //
    // Pattern explanation:
    //   (?:^|[\s'"=/]) — at start-of-string or preceded by whitespace / quote / = / /
    //   \.?env          — ".env" or "env" (the latter only if followed by .something)
    //   ... but we only want dotfile form, so require the leading dot OR a dot-suffix:
    //
    // Simpler canonical form: match the token `.env` optionally followed by
    // `.something` (e.g. `.env.local`, `.env.production`).
    // Also matches path-embedded forms: `config/.env`, `./.env`.
    //
    // Deliberate non-block: `.environment` (no dot-suffix after "env" and no
    // leading dot in the token), `environment` bare word, `readme.env.md` is
    // blocked by this regex (env appears as a dot-segment) — this is acceptable;
    // err toward safety for ambiguous filenames containing ".env." in the path.
    re: /(?:^|[\s'"=/])\.env(?:\.[\w-]+)?\b/,
    reason: 'secret-read',
  },
  {
    re: /\bprintenv\b|\benv\s*\|\s*grep/i,
    reason: 'env-dump',
  },
];

/**
 * Returns whether a shell command is blocked by the live-coder deny-list.
 *
 * @param command - The raw command string passed to `terminal_run`.
 * @returns `{ blocked: false }` when allowed, or `{ blocked: true, reason }` when denied.
 */
export function isCommandBlocked(command: string): { blocked: boolean; reason?: string } {
  const norm = normalizeGitFlags(command);

  for (const rule of GIT_RULES) {
    if (rule.re.test(norm)) {
      return { blocked: true, reason: rule.reason };
    }
  }

  for (const rule of RAW_RULES) {
    if (rule.re.test(command)) {
      return { blocked: true, reason: rule.reason };
    }
  }

  return { blocked: false };
}
