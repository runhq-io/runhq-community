#!/usr/bin/env node
/**
 * Build-artifact scan: run the leak scanner, gitleaks and trufflehog over
 * built output before it is published.
 *
 *   node scripts/scan-artifacts.mjs [--rules <file>]... <dir>...
 *
 * Typical dirs: server/dist, client/dist, packages/{protocol,runtime,shared,ui}/dist,
 * an unpacked `npm pack` tarball. Exit 1 if any gate finds something or could
 * not run. Default rules: scripts/lib/leakRules.public.json.
 *
 * Container images: scan the pushed image's layers with trufflehog directly
 * (verified + unverified, inline ignore tags not honoured):
 *   trufflehog docker --image <ref> --results=verified,unverified,unknown --fail --no-ignore-tag
 * (the binary comes from `node scripts/fetch-scanners.mjs trufflehog`).
 */
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupByFile, loadRuleSet, mergeCompiled } from './lib/communityLeakScan.mjs';
import { scanDirectory, writeGitleaksConfig } from './lib/artifactScan.mjs';

const here = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const rules = [];
const dirs = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--rules') rules.push(argv[++i]);
  else if (argv[i].startsWith('--')) {
    console.error(`unknown option ${argv[i]}`);
    process.exit(2);
  } else dirs.push(argv[i]);
}
if (!dirs.length) {
  console.error('usage: node scripts/scan-artifacts.mjs [--rules <file>]... <dir>...');
  process.exit(2);
}
if (!rules.length) rules.push(join(here, 'lib', 'leakRules.public.json'));

const compiled = mergeCompiled(...rules.map(loadRuleSet));
const cfg = writeGitleaksConfig(compiled);
let bad = false;
try {
  for (const dir of dirs) {
    if (!statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
    console.log(`scanning ${dir}`);
    const results = await scanDirectory(dir, { compiled, gitleaksConfig: cfg.path, prefix: dir, log: (m) => console.log(m) });
    for (const r of results) {
      if (r.status !== 'pass') bad = true;
      for (const [file, list] of groupByFile(r.findings)) {
        console.log(`    ${file}`);
        for (const f of list) console.log(`      ${f.line ?? 0}:${f.column ?? 0} [${f.rule}] ${f.description}: ${f.match}`);
      }
    }
  }
} finally {
  cfg.cleanup();
}
process.exit(bad ? 1 : 0);
