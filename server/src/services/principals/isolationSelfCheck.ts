/**
 * Proof, not configuration: a throwaway principal is launched exactly as a job would be
 * and asserts from inside what the isolation promises. Private browser jobs are offered only when every required
 * assertion holds: the "secrets unreachable" group, hidden process names, and a private /tmp.
 *
 * The probe is one `sh` script printing `name=ok|fail` lines, so the report is a parse, and a launcher that cannot
 * run anything at all is a report of its own (`level: 'none'`, the launcher's error as the reason).
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

export type IsolationLevel = 'none' | 'uid' | 'uid+tmp' | 'uid+tmp+hidepid';

export interface IsolationProbe {
  name: string;
  /** Part of the guarantee: a failure here withholds private browser jobs. */
  required: boolean;
  ok: boolean;
  detail?: string;
}

export interface IsolationReport {
  /** The switch is on and the host can isolate at all. */
  enabled: boolean;
  level: IsolationLevel;
  /** Private browser jobs may start. */
  available: boolean;
  /** Why not, in one sentence for the member; null when available. */
  reason: string | null;
  probes: IsolationProbe[];
  checkedAt: number;
}

export interface SelfCheckTargets {
  /** The server's own pid: its environment must be unreadable. */
  serverPid: number;
  /** Files only the server may read. */
  secretFiles: string[];
  /** A file the server wrote into the shared /tmp: absent inside when /tmp is private. */
  sharedTmpCanary: string;
  /** Another principal's socket directory: unenterable. */
  foreignSocketDir: string;
  /** The probe's own socket path: connectable (its directory enterable). */
  ownSocketDir: string;
  /** A group-shared tree the probe must be able to write in. */
  sharedTree: string;
}

export const PROBE_SCRIPT_HEADER = 'set +e';

/** The POSIX sh script of the probe. Exported so the parser is tested against what really runs. */
export function selfCheckScript(t: SelfCheckTargets): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const lines = [
    PROBE_SCRIPT_HEADER,
    'u=$(id -u); if [ "$u" != "0" ]; then echo uid=ok; else echo uid=fail; fi',
    `caps=$(grep -E '^CapEff:' /proc/self/status | awk '{print $2}'); if [ "$caps" = "0000000000000000" ]; then echo caps=ok; else echo "caps=fail $caps"; fi`,
    `bnd=$(grep -E '^CapBnd:' /proc/self/status | awk '{print $2}'); if [ "$bnd" = "0000000000000000" ]; then echo capbnd=ok; else echo "capbnd=fail $bnd"; fi`,
    `nnp=$(grep -E '^NoNewPrivs:' /proc/self/status | awk '{print $2}'); if [ "$nnp" = "1" ]; then echo nnp=ok; else echo nnp=fail; fi`,
    `if cat /proc/${t.serverPid}/environ >/dev/null 2>&1; then echo server_environ=fail; else echo server_environ=ok; fi`,
    `if [ -e /proc/${t.serverPid} ]; then echo hidepid=fail; else echo hidepid=ok; fi`,
    ...t.secretFiles.map((f, i) => `if cat ${q(f)} >/dev/null 2>&1; then echo "secret_${i}=fail ${f}"; else echo secret_${i}=ok; fi`),
    `if [ -e ${q(t.sharedTmpCanary)} ]; then echo private_tmp=fail; else echo private_tmp=ok; fi`,
    `if ls ${q(t.foreignSocketDir)} >/dev/null 2>&1; then echo foreign_socket=fail; else echo foreign_socket=ok; fi`,
    `if ls ${q(t.ownSocketDir)} >/dev/null 2>&1; then echo own_socket=ok; else echo own_socket=fail; fi`,
    `f=${q(t.sharedTree)}/.runhq-selfcheck-$$; if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo shared_tree=ok; else echo shared_tree=fail; fi`,
    `if ${q('/usr/bin/env')} true 2>/dev/null; then echo exec=ok; else echo exec=fail; fi`,
    // Root re-groups shared project trees (dataDirModes.ensureSharedTree): a hardlink a job made to a file of root's
    // would be re-grouped and made group-writable with them. The kernel must refuse such links (and links in /tmp).
    `if [ "$(cat /proc/sys/fs/protected_hardlinks 2>/dev/null)" = "1" ]; then echo protected_hardlinks=ok; else echo protected_hardlinks=fail; fi`,
    `if [ "$(cat /proc/sys/fs/protected_symlinks 2>/dev/null)" = "1" ]; then echo protected_symlinks=ok; else echo protected_symlinks=fail; fi`,
  ];
  return lines.join('\n');
}

const REQUIRED = new Set(['uid', 'caps', 'capbnd', 'nnp', 'server_environ', 'hidepid', 'private_tmp', 'foreign_socket', 'own_socket', 'shared_tree', 'exec', 'protected_hardlinks', 'protected_symlinks', 'secret_links']);
const PROBE_ORDER = ['uid', 'caps', 'capbnd', 'nnp', 'server_environ', 'hidepid', 'private_tmp', 'foreign_socket', 'own_socket', 'shared_tree', 'exec', 'protected_hardlinks', 'protected_symlinks', 'secret_links'];

/** Parse the probe's output into probes; a name absent from the output is a failure (the script died). */
export function parseSelfCheckOutput(output: string, secretCount: number): IsolationProbe[] {
  const seen = new Map<string, { ok: boolean; detail?: string }>();
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq);
    const rest = line.slice(eq + 1);
    const ok = rest === 'ok' || rest.startsWith('ok ');
    const detail = rest.replace(/^(ok|fail)\s*/, '') || undefined;
    seen.set(name, { ok, detail });
  }
  const names = [...PROBE_ORDER, ...Array.from({ length: secretCount }, (_, i) => `secret_${i}`)];
  return names.map((name) => {
    const got = seen.get(name);
    const required = REQUIRED.has(name) || name.startsWith('secret_');
    return { name, required, ok: got?.ok ?? false, detail: got?.detail ?? (got ? undefined : 'no answer') };
  });
}

export function reportFromProbes(probes: IsolationProbe[], now = Date.now()): IsolationReport {
  const failedRequired = probes.filter((p) => p.required && !p.ok);
  const by = (n: string) => probes.find((p) => p.name === n)?.ok ?? false;
  let level: IsolationLevel = 'none';
  if (failedRequired.length === 0) level = by('private_tmp') ? (by('hidepid') ? 'uid+tmp+hidepid' : 'uid+tmp') : 'uid';
  const available = failedRequired.length === 0;
  return {
    enabled: true,
    level,
    available,
    reason: available
      ? null
      : `Isolation did not hold on this machine (${failedRequired.map((p) => p.name).join(', ')}), so jobs cannot use your browser.`,
    probes,
    checkedAt: now,
  };
}

export function disabledReport(reason: string, now = Date.now()): IsolationReport {
  return { enabled: false, level: 'none', available: false, reason, probes: [], checkedAt: now };
}

/** What runs the probe: the policy's launcher for a throwaway principal. */
export type ProbeRunner = (script: string) => Promise<{ output: string; error: string | null }>;

/**
 * Each server secret is one link only: a second name for it elsewhere on the data volume (made while jobs were still
 * root, before the switch) would be a copy the data dir's modes do not cover, and a shared tree's walk would hand it
 * to every job. Checked by the server itself (a principal cannot stat inside the closed data dir).
 */
export function secretLinksLine(secretFiles: readonly string[], linkCount: (f: string) => number | null = defaultLinkCount): string {
  const extra = secretFiles.filter((f) => (linkCount(f) ?? 1) > 1);
  return extra.length === 0 ? 'secret_links=ok' : `secret_links=fail ${extra.join(', ')} has another name on this volume`;
}

function defaultLinkCount(f: string): number | null {
  try {
    return fs.lstatSync(f).nlink;
  } catch {
    return null;
  }
}

export async function runSelfCheck(targets: SelfCheckTargets, run: ProbeRunner, linkCount?: (f: string) => number | null): Promise<IsolationReport> {
  const script = selfCheckScript(targets);
  const ran = await run(script);
  const error = ran.error;
  const output = `${ran.output}\n${secretLinksLine(targets.secretFiles, linkCount)}\n`;
  const probes = parseSelfCheckOutput(output, targets.secretFiles.length);
  const report = reportFromProbes(probes);
  if (error && !report.available) report.reason = `Isolation could not be checked: ${error}`;
  return report;
}

/** Run `sh -c script` as a prepared launch (`command args` is the already-isolated argv). */
export function execLaunch(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<{ output: string; error: string | null }> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ output: out, error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ output: out, error: code === 0 ? null : (err.trim() || `exit ${code}`) });
    });
  });
}
