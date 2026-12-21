/**
 * Pinned third-party scanners — secrets (gitleaks, trufflehog) and dependency
 * advisories (osv-scanner): download, checksum-verify, cache, run, and
 * normalise their findings.
 *
 * Versions and SHA-256 digests are pinned HERE, not fetched alongside the
 * binary: a release asset swapped upstream fails verification instead of
 * running. To upgrade, change the version and paste the digests from the
 * release's checksums file (verify its signature out of band), then review.
 *
 * Cache: $RUNHQ_SCANNER_CACHE or ~/.cache/runhq-scanners/<tool>/<version>/.
 * No dependencies beyond Node and the system `tar`.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const SCANNERS = {
  gitleaks: {
    version: '8.30.1',
    asset: (v, p) => `gitleaks_${v}_${p}.tar.gz`,
    url: (v, asset) => `https://github.com/gitleaks/gitleaks/releases/download/v${v}/${asset}`,
    platforms: { 'linux-x64': 'linux_x64', 'linux-arm64': 'linux_arm64', 'darwin-x64': 'darwin_x64', 'darwin-arm64': 'darwin_arm64' },
    sha256: {
      linux_x64: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
      linux_arm64: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080',
      darwin_x64: 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709',
      darwin_arm64: 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5',
    },
    binary: 'gitleaks',
  },
  trufflehog: {
    version: '3.100.1',
    asset: (v, p) => `trufflehog_${v}_${p}.tar.gz`,
    url: (v, asset) => `https://github.com/trufflesecurity/trufflehog/releases/download/v${v}/${asset}`,
    platforms: { 'linux-x64': 'linux_amd64', 'linux-arm64': 'linux_arm64', 'darwin-x64': 'darwin_amd64', 'darwin-arm64': 'darwin_arm64' },
    sha256: {
      linux_amd64: 'b2460688116f29ce33f1afe16d14fef3fa3db928e74ba55a6c9fed392c60ad69',
      linux_arm64: '017b4f2124199c164579caff85c07839be1c79f6e5908b0f1dd3bccc775c6452',
      darwin_amd64: '928cb350c72861077e1e05cca1570513418c54ad22a4fd61141f9fc97634c62f',
      darwin_arm64: 'baf7600403c029adcaabbc7efd262c5e26b7c654fb88d7334eb56682aaa2f000',
    },
    binary: 'trufflehog',
  },
  // Released as a bare binary (no archive): the digest is the binary's own.
  'osv-scanner': {
    version: '2.8.0',
    asset: (v, p) => `osv-scanner_${p}`,
    url: (v, asset) => `https://github.com/google/osv-scanner/releases/download/v${v}/${asset}`,
    platforms: { 'linux-x64': 'linux_amd64', 'linux-arm64': 'linux_arm64', 'darwin-x64': 'darwin_amd64', 'darwin-arm64': 'darwin_arm64' },
    sha256: {
      linux_amd64: '8ef2f8645e489d8801cfa658c6e7baca2a51e8972170a09e80bedd4ccb768494',
      linux_arm64: 'ec0fa80a543d7d932b9dbc2e8dab5ccf683a10ca236dde51070509bb04a43f63',
      darwin_amd64: '50661472be93586c427e9bcb285663570e1498f1fa6524e3de539cf6fe23b784',
      darwin_arm64: '43dae2cfd45e3ccddeef50218a098a89b35e6f72aad500b94095cea58fad3ee8',
    },
    binary: 'osv-scanner',
    archive: false,
  },
};

export function scannerCacheDir() {
  return process.env.RUNHQ_SCANNER_CACHE || join(homedir(), '.cache', 'runhq-scanners');
}

function platformKey() {
  return `${process.platform}-${process.arch}`;
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Path of a verified scanner binary, downloading it on first use.
 * Throws (with the reason) when the platform is unsupported, the download is
 * blocked, or the digest does not match — never returns an unverified binary.
 */
export async function ensureScanner(name, { log = () => {} } = {}) {
  const spec = SCANNERS[name];
  if (!spec) throw new Error(`unknown scanner "${name}"`);
  const plat = spec.platforms[platformKey()];
  if (!plat) throw new Error(`${name}: no pinned build for ${platformKey()}`);
  const expected = spec.sha256[plat];
  const dir = join(scannerCacheDir(), name, spec.version, plat);
  const bin = join(dir, spec.binary);
  const stamp = join(dir, '.verified-archive-sha256');
  if (existsSync(bin) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === expected) return bin;

  const asset = spec.asset(spec.version, plat);
  const url = spec.url(spec.version, asset);
  log(`downloading ${name} ${spec.version} (${plat})`);
  let res;
  try {
    res = await fetch(url, { redirect: 'follow' });
  } catch (err) {
    throw new Error(`${name}: download blocked (${url}): ${err.cause?.code || err.message}`);
  }
  if (!res.ok) throw new Error(`${name}: download failed (${url}): HTTP ${res.status}`);
  const archiveBytes = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(archiveBytes).digest('hex');
  if (actual !== expected) throw new Error(`${name}: checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);

  if (spec.archive === false) {
    mkdirSync(dir, { recursive: true });
    const partial = `${bin}.partial`;
    writeFileSync(partial, archiveBytes);
    chmodSync(partial, 0o755);
    renameSync(partial, bin);
    writeFileSync(stamp, `${expected}\n`);
    return bin;
  }

  // Untrusted archive: unpack into its own empty directory, take only the binary.
  const work = mkdtempSync(join(tmpdir(), `runhq-${name}-`));
  try {
    const archive = join(work, asset);
    writeFileSync(archive, archiveBytes);
    const out = join(work, 'x');
    mkdirSync(out);
    const tar = spawnSync('tar', ['-xzf', archive, '-C', out, spec.binary], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(`${name}: could not unpack ${asset}: ${tar.stderr.trim()}`);
    mkdirSync(dir, { recursive: true });
    renameSync(join(out, spec.binary), bin);
    chmodSync(bin, 0o755);
    writeFileSync(stamp, `${expected}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return bin;
}

// ---------------------------------------------------------------------------
// Running + normalising
// ---------------------------------------------------------------------------

function run(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return r;
}

/**
 * gitleaks over a directory (`mode: 'dir'`) or a repository's history
 * (`mode: 'git'`). Exit 0 = clean, 1 = leaks (our --exit-code), else error.
 */
export function runGitleaks(bin, { mode, target, config }) {
  const work = mkdtempSync(join(tmpdir(), 'runhq-gitleaks-report-'));
  try {
    const report = join(work, 'report.json');
    // Suppressions are not honoured: inline gitleaks allow comments are ignored, and the
    // ignore-file lookup points at an empty directory, so a .gitleaksignore
    // planted in the scanned tree has no effect.
    const noIgnore = join(work, 'no-ignore');
    mkdirSync(noIgnore);
    const args = [mode, target, '--no-banner', '--redact', '--exit-code', '1', '--report-format', 'json', '--report-path', report,
      '--log-level', 'error', '--ignore-gitleaks-allow', '--gitleaks-ignore-path', noIgnore];
    if (config) args.push('--config', config);
    const r = run(bin, args);
    if (r.status !== 0 && r.status !== 1) {
      return { status: 'error', findings: [], summary: `gitleaks ${mode} exited ${r.status}: ${(r.stderr || r.stdout).trim().slice(0, 500)}` };
    }
    const raw = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8') || '[]') : [];
    const root = target.replace(/\/+$/, '');
    const findings = raw.map((f) => ({
      file: typeof f.File === 'string' && f.File.startsWith(`${root}/`) ? f.File.slice(root.length + 1) : f.File,
      line: f.StartLine,
      column: f.StartColumn,
      rule: `gitleaks:${f.RuleID}`,
      description: f.Description,
      match: f.Match,
      commit: f.Commit || undefined,
    }));
    if (r.status === 1 && findings.length === 0) {
      return { status: 'error', findings, summary: 'gitleaks reported leaks but wrote no findings' };
    }
    return { status: findings.length ? 'fail' : 'pass', findings, summary: `${findings.length} finding(s)` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * trufflehog over a directory (`mode: 'filesystem'`) or a git repository
 * (`mode: 'git'`, target `file://…`). Reports verified, unverified AND
 * unknown results; --fail makes it exit 183 when anything is found.
 */
export function runTrufflehog(bin, { mode, target, root = null }) {
  // --no-ignore-tag: inline "ignore" tags in the scanned tree are not honoured.
  const args = [mode, target, '--json', '--no-update', '--results=verified,unverified,unknown', '--fail', '--no-ignore-tag', '--fail-on-scan-errors'];
  const r = run(bin, args);
  if (r.status !== 0 && r.status !== 183) {
    return { status: 'error', findings: [], summary: `trufflehog ${mode} exited ${r.status}: ${r.stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 500)}` };
  }
  const findings = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!j.DetectorName) continue;
    const data = j.SourceMetadata?.Data ?? {};
    const src = data.Filesystem ?? data.Git ?? {};
    const raw = String(j.Raw ?? '');
    let file = src.file;
    if (root && typeof file === 'string' && file.startsWith(`${root}/`)) file = file.slice(root.length + 1);
    findings.push({
      file,
      line: src.line,
      rule: `trufflehog:${j.DetectorName}`,
      description: j.Verified ? 'VERIFIED live credential' : (j.VerificationError ? `unknown (verification error: ${j.VerificationError})` : 'unverified'),
      match: raw.length > 8 ? `${raw.slice(0, 4)}…${raw.slice(-2)} (${raw.length} chars)` : '****',
      commit: src.commit || undefined,
      verified: Boolean(j.Verified),
    });
  }
  if (r.status === 183 && findings.length === 0) {
    return { status: 'error', findings, summary: 'trufflehog signalled results but none were parsed' };
  }
  const verified = findings.filter((f) => f.verified).length;
  return { status: findings.length ? 'fail' : 'pass', findings, summary: `${findings.length} finding(s), ${verified} verified` };
}

/**
 * osv-scanner over a lockfile: the known advisories of every package it pins.
 * `config` is the tree's osv-scanner.toml (reviewed ignores, each with a
 * reason and an expiry), honoured when it exists. Exit 0 = none, 1 = some,
 * anything else = the scan itself failed (network, parse): an error, never a pass.
 *
 * One finding per advisory per package version: osv-scanner's groups fold the
 * aliases (a GHSA and its CVE) into one.
 */
export function runOsvScanner(bin, { lockfile, config = null, root = null }) {
  const args = ['scan', 'source', '--lockfile', lockfile, '--format', 'json'];
  if (config) args.push('--config', config);
  const r = run(bin, args);
  if (r.status !== 0 && r.status !== 1) {
    return { status: 'error', findings: [], summary: `osv-scanner exited ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 500)}` };
  }
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return { status: 'error', findings: [], summary: 'osv-scanner wrote no readable JSON report' };
  }
  const findings = [];
  for (const result of report.results ?? []) {
    let file = result.source?.path;
    if (root && typeof file === 'string' && file.startsWith(`${root}/`)) file = file.slice(root.length + 1);
    for (const pkg of result.packages ?? []) {
      const { name, version } = pkg.package ?? {};
      const byId = new Map((pkg.vulnerabilities ?? []).map((v) => [v.id, v]));
      for (const group of pkg.groups ?? []) {
        const vuln = byId.get(group.ids?.[0]) ?? {};
        findings.push({
          file,
          rule: `osv:${group.ids?.[0] ?? vuln.id}`,
          description: `${name}@${version}: ${vuln.summary ?? 'advisory'}${group.max_severity ? ` (CVSS ${group.max_severity})` : ''}`,
          match: (group.aliases ?? []).join(', '),
        });
      }
    }
  }
  if (r.status === 1 && findings.length === 0) {
    return { status: 'error', findings, summary: 'osv-scanner reported advisories but none were parsed' };
  }
  const packages = new Set(findings.map((f) => f.description.split(':')[0])).size;
  return { status: findings.length ? 'fail' : 'pass', findings, summary: `${findings.length} advisory(ies) in ${packages} package version(s)` };
}

