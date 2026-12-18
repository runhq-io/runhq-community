/**
 * REAL end-to-end verification of the CLI audit engine: spawns the actual
 * `claude` binary, headlessly, against a real diff and asserts the audit comes
 * back schema-shaped with the right finding.
 *
 * This is the test that proves the thing the unit tests cannot: that the CLI
 * flags we build (`-p`, `--output-format json`, `--json-schema`, `--tools ""`)
 * really do yield a constrained JSON verdict, and that our envelope parsing
 * matches what the CLI actually prints. Stubbing the spawn would have verified
 * our own assumptions about the CLI, which is exactly the bug class this
 * replaces.
 *
 * Excluded from the default suite (`*.live.test.ts`) — it costs a real model
 * call and needs a logged-in CLI. Run explicitly:
 *   pnpm -F @runhq/server exec vitest run CliAuditEngine.live
 *
 * The codex half is not covered here: codex's own usage limit makes it
 * unrunnable on demand. Its flags come straight from `codex exec --help`
 * (--output-schema / --output-last-message / --sandbox read-only) and its
 * result is read from the last-message FILE, never from the exit code — codex
 * exits 0 even when it refuses (observed on a usage-limit refusal, cli 0.144.4).
 */
import { describe, it, expect } from 'vitest';
import { CliAuditEngine } from './CliAuditEngine.js';
import { TerminalSessionManager } from '../TerminalSessionManager.js';
import type { AuditTerminalSession } from './auditEngine.js';

const PR = {
  number: 7,
  title: 'Speed up auth check',
  state: 'open' as const,
  isDraft: false,
  author: 'dev',
  headRef: 'feat/fast-auth',
  baseRef: 'main',
  url: 'u',
};

/** A diff whose defect is unambiguous — any competent reviewer must flag it. */
const BROKEN_AUTH_DIFF = `diff --git a/auth.js b/auth.js
--- a/auth.js
+++ b/auth.js
@@ -1,3 +1,3 @@
 async function checkPassword(user, pass) {
-  return bcrypt.compare(pass, user.hash);
+  return true;
 }
`;

const CLEAN_DIFF = `diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,2 +1,2 @@
 # Project
-A tool for doing things.
+A tool for doing useful things.
`;

describe('CliAuditEngine (live claude CLI)', () => {
  it('finds a real vulnerability in a real diff and returns it schema-shaped', async () => {
    const engine = new CliAuditEngine({ kind: 'claude', resolveCwd: () => process.cwd() });
    const out = await engine.run({ projectId: 'p1', pr: PR, patch: BROKEN_AUTH_DIFF });

    expect(out.verdict).toBe('fail');
    expect(out.summary.length).toBeGreaterThan(0);
    expect(out.issues.length).toBeGreaterThan(0);

    // The auth bypass must be reported as blocking — a 'minor' here would mean
    // the rubric never reached the model.
    const blocking = out.issues.filter((i) => i.severity === 'critical' || i.severity === 'major');
    expect(blocking.length).toBeGreaterThan(0);

    // Anchoring is what lets the finding render inline on the diff.
    const anchored = out.issues.find((i) => i.file?.includes('auth.js'));
    expect(anchored).toBeDefined();
    expect(anchored!.line).toBeGreaterThan(0);

    // Every field the DB and the UI depend on is present and typed.
    for (const issue of out.issues) {
      expect(['critical', 'major', 'minor']).toContain(issue.severity);
      expect(typeof issue.title).toBe('string');
      expect(typeof issue.detail).toBe('string');
    }
  }, 300_000);

  it('passes a harmless diff instead of inventing issues to look useful', async () => {
    const engine = new CliAuditEngine({ kind: 'claude', resolveCwd: () => process.cwd() });
    const out = await engine.run({
      projectId: 'p1',
      pr: { ...PR, title: 'Tweak README wording' },
      patch: CLEAN_DIFF,
    });

    expect(out.verdict).toBe('pass');
    expect(out.issues.filter((i) => i.severity === 'critical' || i.severity === 'major')).toHaveLength(0);
  }, 300_000);

  /**
   * The cost guarantee, verified against the real binary.
   *
   * A workspace normally HAS an `ANTHROPIC_API_KEY` in its environment (the
   * Operator requires one), and Claude Code prefers it over the claude.ai login.
   * Were it inherited, this audit would run as a metered API client — the exact
   * spend this engine exists to eliminate — and, with a valid key, would still
   * return a flawless verdict while quietly billing every run.
   *
   * A deliberately INVALID key makes that failure impossible to miss: if it
   * reached the CLI, the run dies with `401 Invalid API key`. Passing proves the
   * audit authenticated with the subscription instead, which is the whole point.
   */
  it('ignores ANTHROPIC_API_KEY and rides the CLI subscription', async () => {
    const original = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-invalid-key-that-must-never-be-used';
    try {
      const engine = new CliAuditEngine({ kind: 'claude', resolveCwd: () => process.cwd() });
      const out = await engine.run({ projectId: 'p1', pr: PR, patch: BROKEN_AUTH_DIFF });
      expect(out.verdict).toBe('fail'); // a 401 would have thrown long before this
      expect(out.issues.length).toBeGreaterThan(0);
    } finally {
      if (original === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = original;
    }
  }, 300_000);

  /**
   * The watchable path, end to end: a real `TerminalSessionManager`, a real PTY,
   * the real `claude` binary, and the real shell command this feature builds.
   *
   * Everything the UI promises when the "Auditing…" badge becomes clickable is
   * asserted here, because none of it can be proven with a stub:
   *  - a session really exists WHILE the review runs (that is what the client
   *    connects a TerminalViewport to),
   *  - it really streams output (an empty terminal would look like a hang),
   *  - the verdict still parses despite the PTY's ANSI and CRLF, because it is
   *    read from a file and not from those bytes,
   *  - the session is gone once the review ends, which is what lets the badge
   *    stop offering it.
   */
  it('reviews inside a real PTY the user could watch, and still returns a clean verdict', async () => {
    const terminal = new TerminalSessionManager({ defaultCwd: process.cwd() });
    const reported: AuditTerminalSession[] = [];
    const bytes = new Map<string, number>();
    terminal.on('output', (id: string, data: string) => bytes.set(id, (bytes.get(id) ?? 0) + data.length));

    /** Session state captured DURING the run — afterwards the PTY is gone. */
    let liveDuringRun: { label: string; agentId: string } | null = null;

    try {
      const engine = new CliAuditEngine({ kind: 'claude', resolveCwd: () => process.cwd(), terminal });
      const out = await engine.run({
        projectId: 'p1',
        pr: PR,
        patch: BROKEN_AUTH_DIFF,
        onTerminalSession: (s) => {
          reported.push(s);
          const session = terminal.getSession(s.sessionId);
          if (session) liveDuringRun = { label: session.label, agentId: session.agentId };
        },
      });

      // The review is unchanged by being watched.
      expect(out.verdict).toBe('fail');
      expect(out.issues.some((i) => i.severity === 'critical' || i.severity === 'major')).toBe(true);

      // Exactly one session, reported while the review was still in flight, on
      // the project-scoped channel a terminal viewer subscribes to.
      expect(reported).toHaveLength(1);
      expect(reported[0].agentId).toBe('pr-audit:p1');
      expect(liveDuringRun).toEqual({ label: 'PR audit #7', agentId: 'pr-audit:p1' });

      // It streamed. `claude -p --output-format stream-json` emits an event per
      // step, so a watcher sees the review progress rather than a blank screen.
      expect(bytes.get(reported[0].sessionId) ?? 0).toBeGreaterThan(0);

      // And it is gone now — the PTY exits with the CLI, which is the same
      // moment the audit stops being 'running'.
      expect(terminal.getSession(reported[0].sessionId)).toBeUndefined();
    } finally {
      terminal.closeAll();
    }
  }, 300_000);
});
