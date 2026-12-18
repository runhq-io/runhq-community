/**
 * GitHub's repository-name rules: ASCII letters, digits, `.`, `-` and `_`, up
 * to 100 characters, and neither `.` nor `..`. Mirrored from the RunHQ cloud
 * API's check so a name GitHub would reject is caught in the form instead of round-tripping to find out.
 */
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function isValidRepoName(name: string): boolean {
  return REPO_NAME_RE.test(name) && name !== '.' && name !== '..';
}

/** Fold typed text into something GitHub will accept as a repo name. */
export function sanitizeRepoName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100);
}
