/**
 * PreviewSandbox smoke test — runs ONLY on a real Fly machine when
 * RUNHQ_SANDBOX_SMOKE=1 is set.  Skipped by default so `npm test` stays green.
 *
 * Purpose: end-to-end validation that:
 *  1. `provision` creates the netns + veth and starts the AllowlistProxy.
 *  2. A command wrapped with `wrapCommand` inside the sandbox has DENY-BY-DEFAULT
 *     egress — it cannot reach arbitrary external hosts (even through the proxy,
 *     because the allowlist is empty).
 *  3. `teardown` cleans up without error.
 *  4. ALLOW-THROUGH: provisioning with a non-empty allowlist lets curl reach the
 *     listed host (real HTTP status) while still blocking unlisted hosts.
 *  5. FS CONFINEMENT: bwrap prevents reading a host secret outside /work and /data;
 *     files inside /work remain readable.
 *
 * ─── Deploy-time run procedure ────────────────────────────────────────────────
 *
 * This gate MUST pass on the actual workspace image before enabling the preview
 * sandbox in production (per spec §5.2 — bwrap previously failed on our custom
 * Fly image due to missing kernel capabilities; this test proves it works).
 *
 * Prerequisites (all present in the runhq/server image after Task 1):
 *   - bubblewrap (bwrap), iproute2 (ip), iptables, curl, python3
 *   - Root / CAP_NET_ADMIN (Fly machines run as root)
 *
 * How to run (on a real workspace machine built from the new image):
 *
 *   1. SSH into the machine:
 *        fly ssh console -a <app-name>
 *
 *   2. From the server checkout directory (/app or /home/user/server):
 *        RUNHQ_SANDBOX_SMOKE=1 npx vitest run \
 *          src/services/prPreview/PreviewSandbox.smoke.test.ts
 *
 *   3. Expected output — ALL THREE tests must show as PASS (not skip, not fail):
 *        ✓ a wrapped command has no egress to an unlisted host (deny-by-default)
 *        ✓ allowlisted host is reachable; unlisted host is still blocked
 *        ✓ bwrap FS confinement: host secret not readable; /work file is readable
 *
 *   If any test fails, do NOT enable RUNHQ_PREVIEW_SANDBOX_ENABLED=true in
 *   production.  Diagnose the failure (missing binary, capability, or kernel
 *   module) before proceeding.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Run (on a Fly machine with the new image):
 *   RUNHQ_SANDBOX_SMOKE=1 npx vitest run src/services/prPreview/PreviewSandbox.smoke.test.ts
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import { netnsName, subnetFor, wrapCommand, provision, teardown, type SandboxSpec } from './PreviewSandbox.js';

const execFileAsync = promisify(execFile);
const RUN = process.env.RUNHQ_SANDBOX_SMOKE === '1';

(RUN ? describe : describe.skip)('PreviewSandbox (real machine)', () => {
  it('a wrapped command has no egress to an unlisted host (deny-by-default)', async () => {
    const jobId = 'smoke';
    const { hostIp, proxyPort } = subnetFor(jobId);
    const proxyUrl = `http://${hostIp}:${proxyPort}`;

    const spec: SandboxSpec = {
      jobId,
      worktreePath: process.cwd(),
      dataDir: '/tmp/smoke-data',
      port: 3199,
      netns: netnsName(jobId),
      previewId: 'pv_smoke',
      proxyUrl,
    };

    // Ensure scratch data dir exists
    await execFileAsync('mkdir', ['-p', spec.dataDir]).catch(() => {});

    // Provision with an EMPTY allowlist — no host is reachable
    const { proxy } = await provision(spec, [], /* run = defaultExec */);

    try {
      // wrapCommand builds the `ip netns exec ... bwrap ... bash -lc '...'` argv.
      // curl -m6: 6-second timeout; -o /dev/null: discard body; -w "%{http_code}": print code.
      // If curl cannot connect at all (CONNECT refused by the proxy or no route),
      // it exits non-zero and stdout is empty — we catch that and return 'BLOCKED'.
      const curlCmd = 'curl -s -m6 -o /dev/null -w "%{http_code}" https://api.github.com || echo BLOCKED';
      const { exec, args } = wrapCommand(spec, curlCmd);

      const result = await execFileAsync(exec, args, { timeout: 15_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'BLOCKED'),
        }),
      );

      // deny-by-default means curl cannot connect at all: non-zero exit (caught → 'BLOCKED') or empty stdout.
      // ANY HTTP status code (even 403) would mean the request reached a server = isolation broken.
      const out = String(result.stdout);
      const isBlocked = out.includes('BLOCKED') || out.trim() === '';

      expect(isBlocked).toBe(true);
    } finally {
      await teardown(spec);

      // Remove scratch data dir
      await execFileAsync('rm', ['-rf', spec.dataDir]).catch(() => {});
    }
  }, 30_000 /* 30 second timeout for the full provision → run → teardown cycle */);

  it('allowlisted host is reachable; unlisted host is still blocked', async () => {
    const jobId = 'smoke-allow';
    const { hostIp, proxyPort } = subnetFor(jobId);
    const proxyUrl = `http://${hostIp}:${proxyPort}`;

    const spec: SandboxSpec = {
      jobId,
      worktreePath: process.cwd(),
      dataDir: '/tmp/smoke-allow-data',
      port: 3200,
      netns: netnsName(jobId),
      previewId: 'pv_smoke_allow',
      proxyUrl,
    };

    await execFileAsync('mkdir', ['-p', spec.dataDir]).catch(() => {});

    // Provision with example.com in the allowlist; api.github.com is NOT listed.
    const { proxy } = await provision(spec, ['example.com']);

    try {
      // ── Allowed host: expect a real HTTP response (200 or 301) ──────────
      // curl -L: follow redirects; -m10: generous timeout for a real TLS round-trip.
      // %{http_code} prints the final status code (or 000 if no connection).
      const allowedCmd =
        'curl -s -L -m10 -o /dev/null -w "%{http_code}" https://example.com || echo BLOCKED';
      const { exec: execA, args: argsA } = wrapCommand(spec, allowedCmd);

      const allowedResult = await execFileAsync(execA, argsA, { timeout: 20_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'BLOCKED'),
        }),
      );

      const allowedOut = String(allowedResult.stdout).trim();
      // A real HTTP status (200, 301, 302…) means the connection succeeded.
      // "000" or "BLOCKED" means it did not — the proxy or netns blocked it.
      const httpCode = parseInt(allowedOut, 10);
      expect(
        httpCode >= 200 && httpCode < 400,
        `Expected HTTP 2xx/3xx for allowlisted example.com, got: "${allowedOut}"`,
      ).toBe(true);

      // ── Unlisted host: must be blocked ───────────────────────────────────
      const blockedCmd =
        'curl -s -m6 -o /dev/null -w "%{http_code}" https://api.github.com || echo BLOCKED';
      const { exec: execB, args: argsB } = wrapCommand(spec, blockedCmd);

      const blockedResult = await execFileAsync(execB, argsB, { timeout: 15_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'BLOCKED'),
        }),
      );

      const blockedOut = String(blockedResult.stdout);
      const isBlocked = blockedOut.includes('BLOCKED') || blockedOut.trim() === '';
      expect(
        isBlocked,
        `Expected api.github.com to be blocked but got: "${blockedOut}"`,
      ).toBe(true);
    } finally {
      await teardown(spec);
      await execFileAsync('rm', ['-rf', spec.dataDir]).catch(() => {});
    }
  }, 60_000 /* generous: two curl round-trips + provision/teardown */);

  it('bwrap FS confinement: host secret not readable; /work file is readable', async () => {
    const jobId = 'smoke-fs';
    const { hostIp, proxyPort } = subnetFor(jobId);
    const proxyUrl = `http://${hostIp}:${proxyPort}`;

    // Write a sentinel secret at a well-known host path that is NOT inside /work or /data.
    // bwrap mounts only /work and /data rw; /etc is not bound at all, so the sandboxed
    // process should see the ro system /etc provided by bwrap's --ro-bind — not the real
    // host /etc.  We therefore write to a path that bwrap does NOT bind in: /run/smoke-secret.
    const hostSecretPath = '/run/smoke-secret';
    const secretContent = 'RUNHQ_SMOKE_SECRET_SENTINEL_' + Date.now();

    const worktreePath = '/tmp/smoke-fs-work';
    const dataDir = '/tmp/smoke-fs-data';

    const spec: SandboxSpec = {
      jobId,
      worktreePath,
      dataDir,
      port: 3201,
      netns: netnsName(jobId),
      previewId: 'pv_smoke_fs',
      proxyUrl,
    };

    // Set up directories and the sentinel secret
    await execFileAsync('mkdir', ['-p', worktreePath]).catch(() => {});
    await execFileAsync('mkdir', ['-p', dataDir]).catch(() => {});
    await fs.writeFile(hostSecretPath, secretContent, 'utf8');
    // Write a file the sandbox CAN read (inside worktreePath → /work)
    const workFileContent = 'RUNHQ_WORK_FILE_OK';
    await fs.writeFile(`${worktreePath}/smoke-work-file.txt`, workFileContent, 'utf8');

    // Provision with empty allowlist (network not needed for FS tests)
    const { proxy } = await provision(spec, []);

    try {
      // ── Secret outside /work: must NOT be readable ────────────────────────
      // The bwrap sandbox does not bind /run (host), so /run/smoke-secret is invisible.
      // We attempt to cat it; if visible the output contains the sentinel value.
      // Exit code 1 (file-not-found) or empty stdout = correctly confined.
      const readSecretCmd = `cat ${hostSecretPath} 2>/dev/null || echo NOT_FOUND`;
      const { exec: execS, args: argsS } = wrapCommand(spec, readSecretCmd);

      const secretResult = await execFileAsync(execS, argsS, { timeout: 10_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'NOT_FOUND'),
        }),
      );

      const secretOut = String(secretResult.stdout);
      // The secret must NOT appear in the output — confinement is broken if it does.
      expect(
        secretOut.includes(secretContent),
        `Host secret at ${hostSecretPath} was readable inside the sandbox! Output: "${secretOut}"`,
      ).toBe(false);

      // ── File inside /work: MUST be readable ───────────────────────────────
      const readWorkCmd = 'cat /work/smoke-work-file.txt 2>/dev/null || echo NOT_FOUND';
      const { exec: execW, args: argsW } = wrapCommand(spec, readWorkCmd);

      const workResult = await execFileAsync(execW, argsW, { timeout: 10_000 }).catch(
        (e: NodeJS.ErrnoException & { stdout?: string | Buffer }) => ({
          stdout: String(e.stdout ?? 'NOT_FOUND'),
        }),
      );

      const workOut = String(workResult.stdout).trim();
      expect(
        workOut,
        `Expected /work/smoke-work-file.txt to be readable inside the sandbox`,
      ).toBe(workFileContent);
    } finally {
      await teardown(spec);
      // Clean up host-side files
      await fs.unlink(hostSecretPath).catch(() => {});
      await execFileAsync('rm', ['-rf', worktreePath, dataDir]).catch(() => {});
    }
  }, 30_000);
});
