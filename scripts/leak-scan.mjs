#!/usr/bin/env node
/**
 * Leak scanner CLI — fails (exit 1) on any finding.
 *
 *   node scripts/leak-scan.mjs [--rules <file>]... [--json] [<path>...]
 *   node scripts/leak-scan.mjs [--rules <file>]... --gitleaks-config
 *
 *   --rules <file>       rule set(s) to apply; default scripts/lib/leakRules.public.json
 *   --json               machine-readable findings on stdout
 *   --gitleaks-config    print the equivalent gitleaks TOML instead of scanning
 *   <path>               files/directories to scan (default: the git work tree's
 *                        tracked files when run inside a repository, else ".")
 *
 * In a git work tree with no paths given, only tracked files are scanned (what
 * would be published), read from the index — not untracked build output.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupByFile, isBinary, loadRuleSet, mergeCompiled, scanText, scanTree, toGitleaksToml } from './lib/communityLeakScan.mjs';
import { matchesAny } from './lib/pathGlob.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { rules: [], json: false, gitleaksConfig: false, paths: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--rules') out.rules.push(argv[++i]);
    else if (a === '--json') out.json = true;
    else if (a === '--gitleaks-config') out.gitleaksConfig = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else out.paths.push(a);
  }
  if (!out.rules.length) out.rules.push(join(here, 'lib', 'leakRules.public.json'));
  return out;
}

function trackedFiles() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: top, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
    return { top, files };
  } catch {
    return null;
  }
}

export function formatReport(findings, files) {
  const lines = [];
  for (const [file, list] of groupByFile(findings)) {
    lines.push(file);
    for (const f of list) lines.push(`  ${f.line ? `${f.line}:${f.column}` : 'path'}  [${f.rule}] ${f.description}: ${f.match}`);
  }
  lines.push(`${findings.length} finding(s) in ${new Set(findings.map((f) => f.file)).size} file(s); ${files} file(s) scanned`);
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
    return 0;
  }
  const compiled = mergeCompiled(...args.rules.map(loadRuleSet));
  if (args.gitleaksConfig) {
    process.stdout.write(`${toGitleaksToml(compiled).toml}\n`);
    return 0;
  }
  let findings = [];
  let files = 0;
  const tracked = args.paths.length ? null : trackedFiles();
  if (tracked) {
    for (const rel of tracked.files) {
      if (compiled.skipPaths.length && matchesAny(rel, compiled.skipPaths)) continue;
      let buf;
      try {
        buf = readFileSync(join(tracked.top, rel));
      } catch {
        continue; // deleted in the work tree
      }
      files += 1;
      findings.push(...scanText(rel, isBinary(buf) ? null : buf.toString('utf8'), compiled));
    }
  } else {
    for (const p of args.paths.length ? args.paths : ['.']) {
      const r = scanTree(p, compiled);
      files += r.files;
      const prefix = args.paths.length > 1 && statSync(p).isDirectory();
      findings = findings.concat(prefix ? r.findings.map((f) => ({ ...f, file: join(p, f.file) })) : r.findings);
    }
  }
  if (args.json) process.stdout.write(`${JSON.stringify({ files, findings }, null, 2)}\n`);
  else console.log(formatReport(findings, files));
  return findings.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`leak-scan: ${err.message}`);
    process.exit(2);
  });
}
