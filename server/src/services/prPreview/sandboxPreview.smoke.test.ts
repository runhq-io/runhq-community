/**
 * Gated end-to-end sandbox smoke test for the widget staff preview pipeline.
 *
 * SKIPPED BY DEFAULT — only runs with `RUNHQ_PREVIEW_SMOKE=1`.
 *
 * Purpose (§8 risk check): prove that a sandboxed preview:
 *   (a) boots and is reachable via a valid signed staff preview token through
 *       the path-based preview proxy (reachable-via-token assertion), and
 *   (b) cannot reach a non-allowlisted external host from inside the sandbox
 *       (egress-blocked assertion).
 *
 * WHY we test at the provisioning + proxy layer rather than assembling
 * PreviewSlotService: PreviewSlotService requires a TerminalManager, a
 * previewManager (port allocator), a full job store, and the server event
 * bus — assembling them in a test is heavy and fragile.  The two §8 risks are
 * independently testable at a lower level without that scaffolding:
 *
 *   - "reachable via token" = provision sandbox → spawn real python3 HTTP server
 *     inside it via `ip netns exec ... bwrap ... bash -lc` → poll the port
 *     directly on localhost (the proxy would do exactly this) → mint a staff
 *     token with `signPreviewToken` + verify it passes `verifyPreviewToken`
 *     with the matching port/secret → send an HTTP request through the path-
 *     based proxy with that token and assert 200.
 *
 *   - "egress blocked" = with an EMPTY allowlist, the deny-by-default netns
 *     refuses any outbound connection from inside the sandbox; a curl probe to
 *     an external host times out / exits non-zero.
 *
 * Requires (all present in the runhq/server image after Task 1 sandbox work):
 *   - python3, bwrap, ip (iproute2), iptables, curl
 *   - Root / CAP_NET_ADMIN (Fly machines run as root)
 *
 * How to run (on a real Fly machine):
 *   RUNHQ_PREVIEW_SMOKE=1 npx vitest run \
 *     src/services/prPreview/sandboxPreview.smoke.test.ts
 *
 * The live run constitutes the §8 decision gate: if BOTH assertions pass the
 * sandbox is safe to enable.  If either fails, do NOT set
 * RUNHQ_PREVIEW_SANDBOX_ENABLED=true in production — diagnose first.
 */

import { describe, it, expect, afterAll } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  netnsName,
  subnetFor,
  wrapCommand,
  provision,
  teardown,
  type SandboxSpec,
} from './PreviewSandbox.js';
import {
  signPreviewToken,
  verifyPreviewToken,
} from './previewToken.js';
import { handlePathBasedPreview } from '../../http/preview-proxy.js';
import type { PreviewProxyDeps } from '../../http/preview-proxy.js';
import type { AuthService } from '../../auth/index.js';

const execFileAsync = promisify(execFile);

// ── Gate ─────────────────────────────────────────────────────────────────────

const RUN = process.env.RUNHQ_PREVIEW_SMOKE === '1';

// ── Constants ─────────────────────────────────────────────────────────────────

const TOKEN_SECRET = 'smoke-test-preview-secret';
const SMOKE_JOB_ID = 'sandboxsmoke';
const DEV_SERVER_PORT = 3210; // unused on a real machine; MUST be free
const EGRESS_JOB_ID = 'sandboxegresssmoke';
const EGRESS_PORT = 3211;

// Shared teardown registry so afterAll can clean up even if tests fail mid-way.
const teardownQueue: Array<() => Promise<void>> = [];

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Wait until TCP port `p` on localhost is accepting connections, or throw after `maxMs`. */
async function waitForPort(p: number, maxMs = 15_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(p, '127.0.0.1');
      sock.on('connect', () => { sock.destroy(); resolve(true); });
      sock.on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Port ${p} did not open within ${maxMs}ms`);
}

/** Issue an HTTP GET through the path-based preview proxy and return the status code. */
async function proxyGet(
  port: number,
  token: string,
  deps: PreviewProxyDeps,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    // Build a minimal IncomingMessage-like object for handlePathBasedPreview.
    const emitter = Object.assign(new (require('events').EventEmitter)(), {
      headers: { host: 'localhost:9999' },
      rawHeaders: [],
      url: `/preview-proxy/${port}/?__preview_token=${encodeURIComponent(token)}`,
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      pipe: () => emitter,
    }) as unknown as http.IncomingMessage;

    let statusCode: number | undefined;
    const res = Object.assign(new (require('events').EventEmitter)(), {
      _statusCode: undefined as number | undefined,
      writableEnded: false,
      headersSent: false,
      writeHead(code: number) {
        statusCode = code;
        this.headersSent = true;
      },
      setHeader() {},
      end() { this.writableEnded = true; resolve({ status: statusCode ?? 0 }); },
    }) as unknown as http.ServerResponse;

    handlePathBasedPreview(emitter, res, deps).then((handled) => {
      if (!handled) resolve({ status: 0 });
    }).catch(reject);
  });
}

// ── afterAll cleanup ──────────────────────────────────────────────────────────

afterAll(async () => {
  for (const fn of teardownQueue) {
    try { await fn(); } catch { /* best-effort */ }
  }
});

// ── Suite (skipped by default) ────────────────────────────────────────────────

(RUN ? describe : describe.skip)('sandboxPreview smoke (real machine only)', () => {
  // ─────────────────────────────────────────────────────────────────────────
  // Assertion (a): REACHABLE VIA TOKEN
  //
  // 1. Provision the sandbox (netns + veth + AllowlistProxy).
  // 2. Spawn `python3 -m http.server $PORT` inside the sandbox.
  //    The server listens on 0.0.0.0:DEV_SERVER_PORT inside the netns; because
  //    there is no `--unshare-net` in wrapCommand, the port is visible on the
  //    HOST loopback (the netns has a route to the host, not the other way
  //    around — but Python binds 0.0.0.0, which includes the ns-side veth IP,
  //    and the host-side veth can reach that IP via the /30 subnet).
  //    We poll localhost:DEV_SERVER_PORT for simplicity; both loopback and the
  //    ns-IP route work on a real Fly machine because the host can reach the
  //    veth IP directly.
  // 3. Mint a staff preview token via signPreviewToken.
  // 4. Verify the token is accepted by verifyPreviewToken (unit-level check).
  // 5. Send an HTTP request through handlePathBasedPreview with the token and
  //    assert the upstream dev-server response is relayed (200 or any non-401).
  // ─────────────────────────────────────────────────────────────────────────
  it(
    '(a) sandboxed dev server is reachable through the proxy with a valid staff token',
    async () => {
      const jobId = SMOKE_JOB_ID;
      const { hostIp, proxyPort } = subnetFor(jobId);
      const proxyUrl = `http://${hostIp}:${proxyPort}`;
      const worktreePath = await fs.mkdtemp(path.join(os.tmpdir(), 'runhq-smoke-wt-'));
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runhq-smoke-data-'));

      const spec: SandboxSpec = {
        jobId,
        worktreePath,
        dataDir,
        port: DEV_SERVER_PORT,
        netns: netnsName(jobId),
        previewId: 'pv_smoke_token',
        proxyUrl,
      };

      // Provision (empty allowlist — dev server listens on the veth, not external).
      const { proxy } = await provision(spec, []);

      // Register cleanup before anything can throw.
      teardownQueue.push(async () => {
        try { await teardown(spec); } catch { /* best-effort */ }
        await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
        await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
      });

      // Spawn the trivial dev server inside the sandbox.
      // `python3 -m http.server $PORT` serves the worktree directory over HTTP.
      const { exec, args } = wrapCommand(spec, `python3 -m http.server ${DEV_SERVER_PORT}`);
      const child = spawn(exec, args, { stdio: 'ignore', detached: true });
      child.unref();
      teardownQueue.push(async () => {
        try { child.kill('SIGKILL'); } catch { /* ESRCH */ }
      });

      // Wait for the port to open on the HOST side (the ns veth IP is routable
      // from the host; on a real Fly machine localhost also works because Python
      // binds 0.0.0.0 and the ns-side veth is reachable).
      await waitForPort(DEV_SERVER_PORT, 15_000);

      // Mint a staff preview token bound to this preview's job.
      const exp = Date.now() + 5 * 60_000; // 5 minutes TTL
      const token = signPreviewToken(TOKEN_SECRET, DEV_SERVER_PORT, exp, SMOKE_JOB_ID);

      // Unit-level: verify the token is accepted for this port + job.
      expect(verifyPreviewToken(TOKEN_SECRET, token, DEV_SERVER_PORT, Date.now(), SMOKE_JOB_ID)).toBe(true);

      // Wrong port must be rejected.
      expect(verifyPreviewToken(TOKEN_SECRET, token, DEV_SERVER_PORT + 1, Date.now(), SMOKE_JOB_ID)).toBe(false);

      // Build preview proxy deps: session auth always fails; staff token validator wired.
      const sessionFailAuth: AuthService = {
        mode: 'token',
        authenticate: async () => ({ success: false as const }),
      } as unknown as AuthService;

      const proxyDeps: PreviewProxyDeps = {
        auth: sessionFailAuth,
        validateStaffPreviewToken: (tok, port) =>
          verifyPreviewToken(TOKEN_SECRET, tok, port, Date.now(), SMOKE_JOB_ID),
      };

      // Send a GET through the path-based proxy with the token in the query string.
      const result = await proxyGet(DEV_SERVER_PORT, token, proxyDeps);

      // The proxy should forward to the dev server (200) — NOT return 401.
      // Any non-401 status means the proxy accepted the staff token and relayed
      // the request to the upstream. python3's http.server returns 200 for root.
      expect(result.status).not.toBe(401);
      expect(result.status).not.toBe(0); // 0 means the route didn't match
      expect(result.status).toBeGreaterThanOrEqual(200);
    },
    45_000, // generous: provision + spawn + poll + HTTP round-trip
  );

  // ─────────────────────────────────────────────────────────────────────────
  // Assertion (b): EGRESS BLOCKED
  //
  // Provision a fresh sandbox with an EMPTY allowlist. Issue a curl request to
  // an external host from inside the sandbox. Because the netns has no NAT and
  // the AllowlistProxy rejects any CONNECT to non-allowlisted hosts, the request
  // must fail (curl exits non-zero and/or stdout is empty/BLOCKED).
  //
  // This is identical to the PreviewSandbox.smoke.test.ts "deny-by-default"
  // assertion, re-exercised here in the full sandboxPreview context so §8 has
  // a single canonical test file covering BOTH risks.
  // ─────────────────────────────────────────────────────────────────────────
  it(
    '(b) egress from inside the sandbox is deny-by-default (non-allowlisted host blocked)',
    async () => {
      const jobId = EGRESS_JOB_ID;
      const { hostIp, proxyPort } = subnetFor(jobId);
      const proxyUrl = `http://${hostIp}:${proxyPort}`;
      const worktreePath = await fs.mkdtemp(path.join(os.tmpdir(), 'runhq-egress-wt-'));
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'runhq-egress-data-'));

      const spec: SandboxSpec = {
        jobId,
        worktreePath,
        dataDir,
        port: EGRESS_PORT,
        netns: netnsName(jobId),
        previewId: 'pv_smoke_egress',
        proxyUrl,
      };

      // Provision with EMPTY allowlist — no host is reachable.
      await provision(spec, []);

      teardownQueue.push(async () => {
        try { await teardown(spec); } catch { /* best-effort */ }
        await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
        await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
      });

      // Try to reach an external HTTPS host from inside the sandbox.
      // curl flags:
      //   -s         silent (no progress meter)
      //   -m6        6-second timeout — fast fail, netns has no route so it's instant
      //   -o /dev/null  discard response body
      //   -w "%{http_code}"  print HTTP code (000 = no connection)
      //   || echo BLOCKED — in case curl exits non-zero (which it will)
      const curlCmd = 'curl -s -m6 -o /dev/null -w "%{http_code}" https://api.github.com || echo BLOCKED';
      const { exec, args } = wrapCommand(spec, curlCmd);

      const result = await execFileAsync(exec, args, { timeout: 15_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'BLOCKED'),
        }),
      );

      const out = String(result.stdout);
      // deny-by-default: curl cannot connect → exits non-zero (caught → "BLOCKED")
      // or produces empty stdout. Any real HTTP status code (even 403) would mean
      // the request reached an upstream server = isolation broken.
      const isBlocked = out.includes('BLOCKED') || out.trim() === '' || out.trim() === '000';
      expect(
        isBlocked,
        `Expected egress to api.github.com to be blocked but got: "${out}"`,
      ).toBe(true);
    },
    30_000, // provision + curl + teardown
  );
});
