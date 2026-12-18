#!/usr/bin/env node
/**
 * Download + checksum-verify the pinned secret scanners into the cache and
 * print their paths (one "name<TAB>path" per line).
 *
 *   node scripts/fetch-scanners.mjs [gitleaks] [trufflehog]
 *
 * Pins and cache location: scripts/lib/scanners.mjs. Exit 1 with the reason
 * if a download is blocked or a digest does not match.
 */
import { SCANNERS, ensureScanner } from './lib/scanners.mjs';

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCANNERS);
let failed = false;
for (const name of wanted) {
  try {
    const bin = await ensureScanner(name, { log: (m) => console.error(m) });
    console.log(`${name}\t${bin}`);
  } catch (err) {
    failed = true;
    console.error(`✗ ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
