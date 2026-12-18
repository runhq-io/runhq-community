#!/usr/bin/env node
/**
 * Dependency licence check: every installed package in the pnpm lockfile's
 * dependency graph must carry a licence the AGPL-3.0 app may be distributed
 * with (scripts/lib/licensePolicy.json). Unknown or incompatible → exit 1.
 *
 *   node scripts/check-licenses.mjs [--dev] [--input <pnpm-licenses.json>] [--policy <file>]
 *
 *   --dev     also check devDependencies (default: production graph only — what
 *             ships in the image and the web bundle)
 *   --input   read `pnpm licenses list --json -r` output from a file instead of
 *             running it (needs an installed tree: run after `pnpm install`)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLicense, compilePolicy } from './lib/spdx.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** Flatten `pnpm licenses list --json` ({ license: [{name, versions[], license}] }) into rows. */
export function packagesFromPnpm(json) {
  const rows = [];
  for (const [group, list] of Object.entries(json)) {
    for (const p of list) {
      for (const version of p.versions ?? []) rows.push({ name: p.name, version, declared: p.license ?? group });
    }
  }
  return rows;
}

export function checkAll(rows, policy) {
  const violations = [];
  for (const r of rows) {
    const { verdict, reason } = checkLicense(r.name, r.version, r.declared, policy);
    if (verdict !== 'allowed') violations.push({ ...r, verdict, reason });
  }
  return violations;
}

function main() {
  const argv = process.argv.slice(2);
  let dev = false;
  let input = null;
  let policyPath = join(here, 'lib', 'licensePolicy.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dev') dev = true;
    else if (argv[i] === '--input') input = argv[++i];
    else if (argv[i] === '--policy') policyPath = argv[++i];
    else {
      console.error(`unknown argument ${argv[i]}`);
      return 2;
    }
  }
  const policy = compilePolicy(JSON.parse(readFileSync(policyPath, 'utf8')));
  const raw = input
    ? readFileSync(input, 'utf8')
    : execFileSync('pnpm', ['licenses', 'list', '--json', '-r', ...(dev ? [] : ['--prod'])], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const rows = packagesFromPnpm(JSON.parse(raw));
  const violations = checkAll(rows, policy);
  for (const v of violations) console.log(`✗ ${v.name}@${v.version}: "${v.declared}" — ${v.reason}`);
  console.log(`${rows.length} package version(s) checked, ${violations.length} violation(s)`);
  return violations.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
