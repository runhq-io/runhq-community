/**
 * The `runhq` CLI the coder in every job terminal calls — `runhq
 * ready-for-review` above all, which is the ONLY signal that marks a job done.
 *
 * Two copies are installed on every boot:
 *
 *   - `<dataDir>/bin/` — on the PATH the server injects into terminal sessions.
 *   - `/usr/local/bin/` — always on the system PATH. Agent terminals spawn
 *     `bash --login`, which sources /etc/profile and RESETS PATH, dropping the
 *     server-injected bin dir; without this copy the coder's final
 *     `runhq ready-for-review` dies with "command not found", the job is never
 *     marked done, and it sits in the job list looking stuck.
 *
 * Both are REAL FILES, and that is the load-bearing part. The global entry used
 * to be a symlink into `<dataDir>/bin`, which quietly assumed the writer's data
 * dir outlives the machine. It does not: this same boot path runs in every
 * server process on the box, including ephemeral ones whose data dir is deleted
 * minutes later — `scripts/deploy-preflight.sh` boots the suite inside a
 * `git worktree` snapshot it then `--force` removes, and the integration tests
 * boot against `os.tmpdir()/srv-test-<ts>`. Each of those repointed the machine
 * -global `/usr/local/bin/runhq` at its own throwaway tree, and when the tree
 * went, the link dangled — leaving EVERY coder on the box unable to mark a job
 * done until the primary server happened to restart. This happened via
 * `/tmp/srv-test-*` trees and via a preflight snapshot.
 *
 * Two things close that off, and it takes both:
 *
 *   - The global entry is a COPY, not a link. A copy cannot dangle. The script
 *     is fully self-contained — it reads `RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`
 *     and the port from the environment the server stamps on the terminal, and
 *     embeds nothing about the process that wrote it — so it is meaningful
 *     wherever it is copied to.
 *   - Only a real server boot writes it at all ({@link shouldInstallGlobalCli}).
 *     A copy alone would merely narrow the bug: a suite run from an OLDER
 *     checkout still reinstalls that checkout's CLI — symlink and all — over
 *     the running server's. Machine-global state is not a test's to write.
 *
 * And each write is a rename over a sibling temp file, so replacing the CLI can
 * never be the thing that makes it briefly missing — see {@link writeExecutable}.
 */
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { RUNHQ_DEPLOY_CLI_COMMAND } from './runhqCliDeploy.js';
import { RUNHQ_PREVIEW_CLI_COMMAND } from './runhqCliPreview.js';
import { RUNHQ_AUDIT_CLI_COMMAND } from './runhqCliAudit.js';

/** Always on the system PATH, including in the `bash --login` agent terminals use. */
export const GLOBAL_BIN_DIR = '/usr/local/bin';

/** The two names installed for the CLI. */
export const RUNHQ_CLI_NAMES = ['runhq', 'runhq-ready-for-review'] as const;

/**
 * One `runhq <name> …` command family (`runhq deploy`, the cloud edition's `runhq evolve`…): the constants and
 * functions it adds to the script, and the job routes it calls. The commands a server's CLI has are the shared ones
 * (CORE_RUNHQ_CLI_COMMANDS) and its edition's (ServerEdition.cliCommands), so a command is either wholly there or
 * wholly absent: its help, its dispatch, and the routes its job token may reach (http/jobTokenRoutes.ts).
 */
export interface RunhqCliCommand {
  /** What follows `runhq`. */
  readonly name: string;
  /**
   * Its functions' prefix: the script defines `<fn>Help()`, `<fn>Main(args)` (a promise) and `<fn>Fail(message)`
   * in `lines`, and dispatches `runhq <name> …` to `<fn>Main(process.argv.slice(3))`.
   */
  readonly fn: string;
  /**
   * When `runhq <name>` shows the help, in any shell (it reads nothing of the job): on `help`, on no argument as well,
   * or never (a command whose arguments are free text; it defines no `<fn>Help`).
   */
  readonly help: 'help-argument' | 'no-argument-or-help' | 'none';
  /** Constants its functions read: they go at the TOP of the script. */
  readonly prelude: readonly string[];
  /** Its function declarations. Hoisted, so the dispatch above them can call them. */
  readonly lines: readonly string[];
  /**
   * The `/api/jobs/<id>/…` paths it calls with the job's token, as regular-expression sources for what follows the
   * job id (`deploy/history`). The session-auth middleware lets a token-bearing request through to these only.
   */
  readonly jobTokenRoutes: readonly string[];
}

/** The commands every edition's CLI has, after the edition's own. */
export const CORE_RUNHQ_CLI_COMMANDS: readonly RunhqCliCommand[] = [RUNHQ_DEPLOY_CLI_COMMAND, RUNHQ_PREVIEW_CLI_COMMAND, RUNHQ_AUDIT_CLI_COMMAND];

/** The commands a server's CLI has: its edition's, then the shared ones. */
export function runhqCliCommands(editionCommands: readonly RunhqCliCommand[] = []): readonly RunhqCliCommand[] {
  const commands = [...editionCommands, ...CORE_RUNHQ_CLI_COMMANDS];
  const names = new Set<string>();
  for (const command of commands) {
    if (BUILTIN_COMMANDS.includes(command.name) || names.has(command.name)) throw new Error(`runhq ${command.name} is defined twice`);
    names.add(command.name);
  }
  return commands;
}

/** The commands the script itself implements: marking the job done, and its words to the people watching it. */
const BUILTIN_COMMANDS: readonly string[] = ['ready-for-review', 'ready', 'say', 'milestone'];

const HELP_ARGS = '["help", "--help", "-h"]';

/**
 * The CLI itself, with `editionCommands` (ServerEdition.cliCommands) before the shared ones. Self-contained by
 * construction: no absolute path, no data dir, nothing that ties it to the process that wrote it — which is what
 * makes installing it as a plain copy in two places correct.
 */
export function runhqCliScript(editionCommands: readonly RunhqCliCommand[] = []): string {
  const commands = runhqCliCommands(editionCommands);
  return [
    '#!/usr/bin/env node',
    'const command = process.argv[2];',
    'const jobId = process.env.RUNHQ_JOB_ID;',
    'const token = process.env.RUNHQ_READY_TOKEN;',
    'const port = process.env.RUNHQ_SERVER_PORT || process.env.RUNHQ_HOOKS_PORT || "3001";',
    ...commands.flatMap((c) => c.prelude),
    // `runhq <command> help` reads nothing from the job, so it works in any shell.
    ...commands.filter((c) => c.help !== 'none').flatMap((c) => [
      c.help === 'no-argument-or-help'
        ? `if (command === ${JSON.stringify(c.name)} && (!process.argv[3] || ${HELP_ARGS}.includes(process.argv[3]))) {`
        : `if (command === ${JSON.stringify(c.name)} && ${HELP_ARGS}.includes(process.argv[3])) {`,
      `  ${c.fn}Help();`,
      '  process.exit(0);',
      '}',
    ]),
    'if (!jobId || !token) {',
    '  console.error("This terminal is not linked to a RunHQ job. RUNHQ_JOB_ID and RUNHQ_READY_TOKEN are required.");',
    '  process.exit(1);',
    '}',
    'if (command === "say" || command === "milestone") {',
    '  const message = process.argv.slice(3).join(" ").trim();',
    '  if (!message) { console.error(`Usage: runhq ${command} "<message>"`); process.exit(2); }',
    '  const path = command === "say" ? "say" : "milestone";',
    '  const url = `http://127.0.0.1:${port}/api/jobs/${encodeURIComponent(jobId)}/${path}`;',
    '  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-RunHQ-Job-Token": token }, body: JSON.stringify({ message }) })',
    '    .then(async (res) => { const t = await res.text(); if (!res.ok) { console.error(t || ("HTTP " + res.status)); process.exit(1); } })',
    '    .catch((err) => { console.error(err && err.message ? err.message : String(err)); process.exit(1); });',
    '} else if (command === "ready-for-review" || command === "ready") {',
    '  const args = process.argv.slice(3);',
    '  const summaryParts = [];',
    '  for (let i = 0; i < args.length; i += 1) {',
    '    const arg = args[i];',
    '    if (arg === "--summary") {',
    '      const value = args[i + 1];',
    '      if (!value) {',
    '        console.error("--summary requires a value");',
    '        process.exit(2);',
    '      }',
    '      summaryParts.push(value);',
    '      i += 1;',
    '    } else if (arg.startsWith("--summary=")) {',
    '      summaryParts.push(arg.slice("--summary=".length));',
    '    } else {',
    '      summaryParts.push(arg);',
    '    }',
    '  }',
    '  const summary = summaryParts.join(" ").trim() || process.env.RUNHQ_READY_SUMMARY || "Ready for review";',
    '  const url = `http://127.0.0.1:${port}/api/jobs/${encodeURIComponent(jobId)}/ready-for-review`;',
    '  fetch(url, {',
    '    method: "POST",',
    '    headers: { "Content-Type": "application/json", "X-RunHQ-Job-Token": token },',
    '    body: JSON.stringify({ summary }),',
    '  }).then(async (res) => {',
    '    const text = await res.text();',
    '    let body = {};',
    '    if (text) {',
    '      try { body = JSON.parse(text); } catch { body = { error: text }; }',
    '    }',
    '    if (!res.ok || body.success === false) {',
    '      console.error(body.error || `HTTP ${res.status}`);',
    '      process.exit(1);',
    '    }',
    '    console.log("Marked ready for review.");',
    // A customer ticket's job cannot push (it holds no git credential): the server pushed its branch, or says why not.
    '    if (body.pushed && body.pushed.branch) console.log("RunHQ pushed " + body.pushed.branch + " to GitHub for you; the pull request opens from it.");',
    '    if (body.pushError) console.error(body.pushError);',
    '  }).catch((err) => {',
    '    console.error(err && err.message ? err.message : String(err));',
    '    process.exit(1);',
    '  });',
    ...commands.flatMap((c) => [
      `} else if (command === ${JSON.stringify(c.name)}) {`,
      `  ${c.fn}Main(process.argv.slice(3)).catch((err) => ${c.fn}Fail(err && err.message ? err.message : String(err)));`,
    ]),
    '} else {',
    `  console.error(${JSON.stringify(`Usage: runhq <${['ready-for-review', 'say', 'milestone', ...commands.map((c) => c.name)].join('|')}> [args...]`)});`,
    '  process.exit(2);',
    '}',
    ...commands.flatMap((c) => c.lines),
    '',
  ].join('\n');
}

/**
 * The `runhq-ready-for-review` convenience wrapper, pinned to the copy of the
 * CLI that sits beside it. Each install site points at its OWN `runhq`, so the
 * global wrapper never reaches back into a data dir that may be gone.
 */
export function readyForReviewWrapper(runhqPath: string): string {
  return [
    '#!/bin/sh',
    `exec "${runhqPath}" ready-for-review "$@"`,
    '',
  ].join('\n');
}

/**
 * Replace one executable ATOMICALLY: write a uniquely-named sibling, make it
 * executable, then `rename` it onto the destination.
 *
 * The obvious `unlink` + `writeFileSync` + `chmod` is wrong here in a way that
 * reintroduces the very failure this file exists to prevent. Every server boot
 * runs this over a name agents call constantly, and that sequence leaves three
 * windows in which `runhq ready-for-review` fails: the name does not exist
 * (ENOENT), the name exists but is still at the umask's mode (EACCES), or the
 * process dies between the unlink and the write and the CLI is simply gone
 * until the next boot. `rename` has none of them — the destination is either
 * the old file or the new one, never nothing and never half-written — and it
 * also removes the reason the unlink was there: `rename` replaces a NAME and
 * never follows it, so an old server's symlink is swapped out rather than
 * written through (`writeFileSync` follows a symlink and would recreate the
 * file inside the deleted tree the link points at).
 *
 * The temp file is a sibling so the rename stays within one filesystem, which
 * is what makes it atomic; a failure cleans it up rather than littering the
 * directory agents read.
 */
function writeExecutable(filePath: string, contents: string): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    writeFileSync(tmpPath, contents);
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** One install site's outcome — reported rather than thrown, so a read-only
 *  `/usr/local/bin` degrades to a warning instead of taking the boot down. */
export interface RunhqCliInstallResult {
  /** Absolute path of the CLI inside `binDir` — the copy the server puts on PATH. */
  binPath: string;
  /** Non-fatal problems, already phrased for the log. */
  warnings: string[];
}

export interface InstallRunhqCliOptions {
  /** The edition's own commands (ServerEdition.cliCommands). */
  editionCommands?: readonly RunhqCliCommand[];
  /** Overridable for tests. */
  globalBinDir?: string;
  /**
   * Whether this process may claim the machine-global copy. Defaults to
   * {@link shouldInstallGlobalCli}.
   */
  installGlobal?: boolean;
}

/**
 * May THIS process write the machine-global CLI?
 *
 * Only a real server boot may. `/usr/local/bin` is shared by every process on
 * the box, and this install path runs inside the test suite too — `startServer`
 * is booted by `tools.integration.test.ts` against a throwaway data dir, and
 * `scripts/deploy-preflight.sh` runs that whole suite inside a `git worktree`
 * snapshot it then deletes. A test process claiming a machine-global name is
 * how the original failure happened, and writing a real file instead of a
 * symlink only narrows it: a suite run from an OLDER checkout still installs
 * that checkout's version of the CLI over the running server's, and a suite run
 * from a newer one installs a CLI the live server may not speak yet. Neither is
 * a test's business. Mutating shared machine state is not something an
 * automated test may do, so the runner's own marker is the honest gate.
 */
export function shouldInstallGlobalCli(): boolean {
  return !process.env.VITEST && process.env.NODE_ENV !== 'test';
}

/**
 * Install the CLI into the server's own bin dir and (unless this is a test
 * process) into the global one.
 *
 * The bin-dir copy is required — it is the PATH the server stamps on terminals —
 * so a failure there throws. The global copy is best-effort: an immutable
 * `/usr/local/bin` must not stop the server from booting. Its failure is
 * returned rather than swallowed so the caller can say so out loud, because
 * losing it is exactly the "job never gets marked done" failure this whole file
 * exists to prevent.
 */
export function installRunhqCli(binDir: string, options: InstallRunhqCliOptions = {}): RunhqCliInstallResult {
  const globalBinDir = options.globalBinDir ?? GLOBAL_BIN_DIR;
  const installGlobal = options.installGlobal ?? shouldInstallGlobalCli();
  const warnings: string[] = [];
  const script = runhqCliScript(options.editionCommands ?? []);

  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, 'runhq');
  writeExecutable(binPath, script);
  writeExecutable(join(binDir, 'runhq-ready-for-review'), readyForReviewWrapper(binPath));

  if (installGlobal) {
    try {
      const globalPath = join(globalBinDir, 'runhq');
      writeExecutable(globalPath, script);
      writeExecutable(join(globalBinDir, 'runhq-ready-for-review'), readyForReviewWrapper(globalPath));
    } catch (err) {
      warnings.push(`could not install the runhq CLI into ${globalBinDir}: ${(err as Error).message}`);
    }
  }

  return { binPath, warnings };
}
