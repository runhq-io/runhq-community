/**
 * Run every scanner over a directory: the leak scanner (our rules), gitleaks
 * `dir` (its defaults + our rules) and trufflehog `filesystem` (verified,
 * unverified and unknown). Used for the exported source tree and for build
 * artifacts (`dist/`, unpacked npm tarballs). Gate results share one shape:
 *
 *   { id, title, status: 'pass' | 'fail' | 'error', summary, findings[] }
 *
 * `error` means the gate could not run (e.g. a scanner download was blocked);
 * it fails an export exactly like findings do — a gate that did not run never
 * counts as passed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanTree, toGitleaksToml } from './communityLeakScan.mjs';
import { ensureScanner, runGitleaks, runTrufflehog } from './scanners.mjs';

export async function timed(id, title, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    return { id, title, ...r, durationMs: Date.now() - t0 };
  } catch (err) {
    return { id, title, status: 'error', summary: err.message, findings: [], durationMs: Date.now() - t0 };
  }
}

/** Write the gitleaks TOML for `compiled` to a private temp file; returns { path, jsOnlyRules, cleanup }. */
export function writeGitleaksConfig(compiled) {
  const dir = mkdtempSync(join(tmpdir(), 'runhq-gitleaks-cfg-'));
  const { toml, jsOnlyRules } = toGitleaksToml(compiled);
  const path = join(dir, 'gitleaks.toml');
  writeFileSync(path, toml, { mode: 0o600 });
  return { path, jsOnlyRules, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * The three directory gates. `prefix` namespaces gate ids (e.g. "artifact:server/dist").
 */
export async function scanDirectory(dir, { compiled, gitleaksConfig, prefix = '', log = () => {} }) {
  const id = (s) => (prefix ? `${prefix}:${s}` : s);
  const results = [];
  results.push(await timed(id('leak-scan'), `leak scanner (${compiled.rules.length} rules)`, () => {
    const { files, findings } = scanTree(dir, compiled);
    return { status: findings.length ? 'fail' : 'pass', summary: `${findings.length} finding(s) in ${new Set(findings.map((f) => f.file)).size} of ${files} file(s)`, findings };
  }));
  log(`  ${results.at(-1).id}: ${results.at(-1).status} — ${results.at(-1).summary}`);
  results.push(await timed(id('gitleaks-dir'), 'gitleaks dir (default + RunHQ rules)', async () => {
    const bin = await ensureScanner('gitleaks', { log });
    return runGitleaks(bin, { mode: 'dir', target: dir, config: gitleaksConfig });
  }));
  log(`  ${results.at(-1).id}: ${results.at(-1).status} — ${results.at(-1).summary}`);
  results.push(await timed(id('trufflehog-filesystem'), 'trufflehog filesystem (verified + unverified + unknown)', async () => {
    const bin = await ensureScanner('trufflehog', { log });
    return runTrufflehog(bin, { mode: 'filesystem', target: dir, root: dir.replace(/\/+$/, '') });
  }));
  log(`  ${results.at(-1).id}: ${results.at(-1).status} — ${results.at(-1).summary}`);
  return results;
}

/** The two history gates over a git repository (the fresh export repo). */
export async function scanGitHistory(repoDir, { gitleaksConfig, log = () => {} }) {
  const results = [];
  results.push(await timed('gitleaks-git', 'gitleaks git (export history)', async () => {
    const bin = await ensureScanner('gitleaks', { log });
    return runGitleaks(bin, { mode: 'git', target: repoDir, config: gitleaksConfig });
  }));
  log(`  ${results.at(-1).id}: ${results.at(-1).status} — ${results.at(-1).summary}`);
  results.push(await timed('trufflehog-git', 'trufflehog git file:// (export history)', async () => {
    const bin = await ensureScanner('trufflehog', { log });
    return runTrufflehog(bin, { mode: 'git', target: `file://${repoDir}` });
  }));
  log(`  ${results.at(-1).id}: ${results.at(-1).status} — ${results.at(-1).summary}`);
  return results;
}
