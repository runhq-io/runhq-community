/**
 * Leak scanner for the RunHQ Community public tree (no dependencies).
 *
 * The engine is public: the public repository's CI runs it with the public
 * rule set (`scripts/lib/leakRules.public.json`). The private monorepo adds a
 * second, private rule set (internal hosts, customer names, hashed
 * identifiers) when it exports — that file never leaves the private repo.
 *
 * Every finding fails the scan. There is no inline "allow" comment: a rule's
 * allowlist lives in the rule set, next to the rule, where review sees it.
 *
 * Rule kinds (see `RULE_KINDS`):
 *   regex        a pattern; optional `allow` (regexes the WHOLE match must
 *                fully match to be ignored), `require` (regexes the match must
 *                also contain), `entropy` ({ group, min }: Shannon bits/char of
 *                a capture group)
 *   email        every e-mail address, except reserved domains/TLDs and exact
 *                allowlisted addresses
 *   ipv4         every IPv4 literal (dotted, or dashed as a hostname label:
 *                a-b-c-d.sslip.io) outside the allowed CIDR ranges
 *   terms        names matched per identifier segment, case-insensitively
 *                (`acmeCorp`, `acme-corp`, `ACME_CORP` all contain `acme`);
 *                `phrases` match across separators; non-ASCII terms match as
 *                substrings
 *   hashedToken  tokens matching `token` whose SHA-256 is listed — for values
 *                that must not be written down in plain text anywhere
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertValidGlob, globToRegExp, matchesAny } from './pathGlob.mjs';

export const RULE_KINDS = ['regex', 'email', 'ipv4', 'terms', 'hashedToken'];

// ---------------------------------------------------------------------------
// Rule-set validation + compilation
// ---------------------------------------------------------------------------

function compileRe(source, flags, where) {
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new Error(`${where}: invalid regex ${JSON.stringify(source)}: ${err.message}`);
  }
}

function assertStringArray(value, where) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
    throw new Error(`${where} must be an array of non-empty strings`);
  }
}

function parseCidr(cidr, where) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!m) throw new Error(`${where}: "${cidr}" is not an IPv4 CIDR`);
  const octets = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (octets.some((o) => o > 255) || bits > 32) throw new Error(`${where}: "${cidr}" is out of range`);
  const base = ipToInt(octets);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  if ((base & mask) >>> 0 !== base) throw new Error(`${where}: "${cidr}" has host bits set`);
  return { base, mask, cidr };
}

function ipToInt(octets) {
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

/**
 * Validate a rule set object and compile it. Throws with a precise message on
 * any problem — a malformed rule set must never silently scan for nothing.
 */
export function compileRuleSet(ruleSet, origin = 'rule set') {
  if (!ruleSet || typeof ruleSet !== 'object') throw new Error(`${origin}: must be an object`);
  if (ruleSet.version !== 1) throw new Error(`${origin}: "version" must be 1`);
  if (!Array.isArray(ruleSet.rules) || ruleSet.rules.length === 0) throw new Error(`${origin}: "rules" must be a non-empty array`);
  const ids = new Set();
  const skip = ruleSet.skipPaths ?? [];
  if (skip.length) assertStringArray(skip, `${origin}: skipPaths`);
  for (const g of skip) assertValidGlob(g);
  const compiled = [];
  for (const [i, rule] of ruleSet.rules.entries()) {
    const where = `${origin}: rules[${i}]${rule && rule.id ? ` (${rule.id})` : ''}`;
    if (!rule || typeof rule !== 'object') throw new Error(`${where}: must be an object`);
    if (typeof rule.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(rule.id)) throw new Error(`${where}: "id" must be kebab-case`);
    if (ids.has(rule.id)) throw new Error(`${where}: duplicate id`);
    ids.add(rule.id);
    if (typeof rule.description !== 'string' || !rule.description) throw new Error(`${where}: "description" is required`);
    if (!RULE_KINDS.includes(rule.kind)) throw new Error(`${where}: "kind" must be one of ${RULE_KINDS.join(', ')}`);
    const base = { id: rule.id, kind: rule.kind, description: rule.description, secret: rule.secret === true, origin };
    switch (rule.kind) {
      case 'regex': {
        if (typeof rule.pattern !== 'string') throw new Error(`${where}: "pattern" is required`);
        const flags = rule.flags ?? '';
        if (!/^i?$/.test(flags)) throw new Error(`${where}: "flags" may only be "" or "i"`);
        const re = compileRe(rule.pattern, `g${flags}`, where);
        if (re.test('')) throw new Error(`${where}: pattern matches the empty string`);
        const allow = (rule.allow ?? []).map((a) => compileRe(`^(?:${a})$`, flags, `${where} allow`));
        const require = (rule.require ?? []).map((a) => compileRe(a, '', `${where} require`));
        let entropy = null;
        if (rule.entropy) {
          const { group, min } = rule.entropy;
          if (!Number.isInteger(group) || group < 0 || typeof min !== 'number') throw new Error(`${where}: "entropy" needs integer "group" and number "min"`);
          entropy = { group, min };
        }
        compiled.push({ ...base, re, allow, require, entropy, gitleaks: rule.gitleaks !== false, pattern: rule.pattern, flags, allowSources: rule.allow ?? [] });
        break;
      }
      case 'email': {
        const allowDomains = (rule.allowDomains ?? []).map((d) => d.toLowerCase());
        const allowTlds = (rule.allowTlds ?? []).map((d) => d.toLowerCase());
        assertStringArray(allowDomains, `${where}: allowDomains`);
        assertStringArray(allowTlds, `${where}: allowTlds`);
        const allowAddresses = (rule.allowAddresses ?? []).map((a) => compileRe(`^(?:${a})$`, 'i', `${where} allowAddresses`));
        compiled.push({ ...base, allowDomains, allowTlds, allowAddresses });
        break;
      }
      case 'ipv4': {
        assertStringArray(rule.allowCidrs, `${where}: allowCidrs`);
        compiled.push({ ...base, allowCidrs: rule.allowCidrs.map((c) => parseCidr(c, where)) });
        break;
      }
      case 'terms': {
        const terms = rule.terms ?? [];
        const phrases = rule.phrases ?? [];
        if (terms.length + phrases.length === 0) throw new Error(`${where}: needs "terms" or "phrases"`);
        if (terms.length) assertStringArray(terms, `${where}: terms`);
        if (phrases.length) assertStringArray(phrases, `${where}: phrases`);
        for (const t of terms) {
          // eslint-disable-next-line no-control-regex
          if (/^[\x00-\x7f]+$/.test(t) && !/^[a-z0-9]+$/.test(t)) throw new Error(`${where}: ASCII term "${t}" must be one lower-case alphanumeric segment (use "phrases" for more)`);
        }
        const segmentTerms = new Set(terms.filter((t) => /^[a-z0-9]+$/.test(t)));
        const substringTerms = terms.filter((t) => !segmentTerms.has(t));
        const phraseRes = phrases.map((p) => ({
          phrase: p,
          re: compileRe(p.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_.-]*'), 'gi', where),
        }));
        compiled.push({ ...base, segmentTerms, substringTerms, phraseRes });
        break;
      }
      case 'hashedToken': {
        if (typeof rule.token !== 'string') throw new Error(`${where}: "token" (regex) is required`);
        assertStringArray(rule.sha256, `${where}: sha256`);
        if (rule.sha256.some((h) => !/^[0-9a-f]{64}$/.test(h))) throw new Error(`${where}: sha256 entries must be lower-case hex SHA-256`);
        const flags = rule.flags ?? '';
        compiled.push({ ...base, re: compileRe(rule.token, `g${flags}`, where), hashes: new Set(rule.sha256) });
        break;
      }
      default:
        break;
    }
  }
  return { rules: compiled, skipPaths: skip };
}

/** Merge several compiled rule sets (rule ids must stay unique across them). */
export function mergeCompiled(...sets) {
  const ids = new Set();
  const rules = [];
  const skipPaths = [];
  for (const s of sets) {
    for (const r of s.rules) {
      if (ids.has(r.id)) throw new Error(`rule id "${r.id}" is defined twice (${r.origin})`);
      ids.add(r.id);
      rules.push(r);
    }
    skipPaths.push(...s.skipPaths);
  }
  return { rules, skipPaths };
}

/** A compiled rule set restricted to the rules `predicate` keeps (e.g. only secret formats). */
export function selectRules(compiled, predicate) {
  return { rules: compiled.rules.filter(predicate), skipPaths: compiled.skipPaths };
}

/** The public rule set shipped next to this module, compiled. */
export function loadPublicRules() {
  return loadRuleSet(new URL('./leakRules.public.json', import.meta.url));
}

export function loadRuleSet(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
  return compileRuleSet(raw, file);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

export function shannonEntropy(s) {
  if (!s) return 0;
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const EMAIL_RE = /[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,24}\b/g;
// Four dotted decimals not glued to more dotted numbers (so 1.2.3.4.5 is not an IP).
const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g;
/** The same address written with dashes as a hostname label, as wildcard-DNS services take it (a-b-c-d.sslip.io, a-b-c-d.nip.io). */
const IPV4_DASHED_RE = /(?<!\d)(?<!\d-)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})(?=\.[A-Za-z])/g;
const SEGMENT_TOKEN_RE = /[A-Za-z0-9]+/g;
const CAMEL_SPLIT_RE = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g;

function emailAllowed(rule, address) {
  const lower = address.toLowerCase();
  const domain = lower.slice(lower.lastIndexOf('@') + 1);
  if (rule.allowAddresses.some((re) => re.test(lower))) return true;
  if (rule.allowDomains.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  return rule.allowTlds.includes(tld);
}

function ipAllowed(rule, int) {
  return rule.allowCidrs.some(({ base, mask }) => ((int & mask) >>> 0) === base);
}

/** Every match of one rule in `text`, as { index, length, match }. */
function* matchRule(rule, text) {
  switch (rule.kind) {
    case 'regex': {
      rule.re.lastIndex = 0;
      for (const m of text.matchAll(rule.re)) {
        const s = m[0];
        if (rule.allow.some((a) => a.test(s))) continue;
        if (rule.require.length && !rule.require.every((r) => r.test(s))) continue;
        if (rule.entropy) {
          const g = m[rule.entropy.group];
          if (g === undefined || shannonEntropy(g) < rule.entropy.min) continue;
        }
        yield { index: m.index, length: s.length, match: s };
      }
      break;
    }
    case 'email': {
      for (const m of text.matchAll(EMAIL_RE)) {
        if (!emailAllowed(rule, m[0])) yield { index: m.index, length: m[0].length, match: m[0] };
      }
      break;
    }
    case 'ipv4': {
      for (const m of [...text.matchAll(IPV4_RE), ...text.matchAll(IPV4_DASHED_RE)]) {
        const octets = m.slice(1, 5).map(Number);
        if (octets.some((o) => o > 255)) continue;
        if (m.slice(1, 5).some((o) => o.length > 1 && o.startsWith('0'))) continue; // 01.02.03.04 is a version/date, not an address
        if (m.index >= 2 && /[A-Za-z]\/$/.test(text.slice(m.index - 2, m.index))) continue; // Product/131.0.0.0 is a user-agent version
        if (/§\s?$/.test(text.slice(Math.max(0, m.index - 2), m.index))) continue; // RFC 4291 §2.5.5.1 is a section number
        if (!ipAllowed(rule, ipToInt(octets))) yield { index: m.index, length: m[0].length, match: m[0] };
      }
      break;
    }
    case 'terms': {
      if (rule.segmentTerms.size) {
        for (const tok of text.matchAll(SEGMENT_TOKEN_RE)) {
          for (const seg of tok[0].matchAll(CAMEL_SPLIT_RE)) {
            if (rule.segmentTerms.has(seg[0].toLowerCase())) {
              yield { index: tok.index + seg.index, length: seg[0].length, match: seg[0], context: tok[0] };
            }
          }
        }
      }
      for (const t of rule.substringTerms) {
        let at = text.indexOf(t);
        while (at !== -1) {
          yield { index: at, length: t.length, match: t };
          at = text.indexOf(t, at + t.length);
        }
      }
      for (const { re } of rule.phraseRes) {
        re.lastIndex = 0;
        for (const m of text.matchAll(re)) yield { index: m.index, length: m[0].length, match: m[0] };
      }
      break;
    }
    case 'hashedToken': {
      rule.re.lastIndex = 0;
      for (const m of text.matchAll(rule.re)) {
        const digest = createHash('sha256').update(m[0]).digest('hex');
        if (rule.hashes.has(digest)) yield { index: m.index, length: m[0].length, match: m[0] };
      }
      break;
    }
    default:
      break;
  }
}

/** Mask the middle of a secret-shaped match so reports never re-leak it. */
export function redact(s) {
  if (s.length <= 8) return '*'.repeat(s.length);
  return `${s.slice(0, 4)}…${s.slice(-2)} (${s.length} chars)`;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function locate(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo] + 1 };
}

/**
 * Scan one file's text (and its path — names leak too).
 * Returns findings: { file, line, column, rule, description, match }.
 */
export function scanText(file, text, compiled) {
  const findings = [];
  for (const rule of compiled.rules) {
    for (const hit of matchRule(rule, file)) {
      findings.push({ file, line: 0, column: hit.index + 1, rule: rule.id, description: `${rule.description} (in the file path)`, match: rule.secret ? redact(hit.match) : hit.match });
    }
  }
  if (text === null) return findings;
  let starts = null;
  for (const rule of compiled.rules) {
    for (const hit of matchRule(rule, text)) {
      starts ??= lineStarts(text);
      const { line, column } = locate(starts, hit.index);
      findings.push({ file, line, column, rule: rule.id, description: rule.description, match: rule.secret ? redact(hit.match) : hit.match });
    }
  }
  return findings;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Binary content is not text-scanned (path still is). A file is binary when it
 * is not valid UTF-8. A NUL byte alone does not make it so: git's "NUL in the
 * first 8 KB" heuristic would skip a source file that tests control
 * characters, and with it everything else that file says.
 */
export function isBinary(buf) {
  try {
    UTF8.decode(buf);
    return false;
  } catch {
    return true;
  }
}

/**
 * Scan every regular file under `root` (no symlink following).
 * `ignoreDirs` are directory names never entered (e.g. node_modules, .git).
 */
export function scanTree(root, compiled, { ignoreDirs = ['.git', 'node_modules'] } = {}) {
  const findings = [];
  let files = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoreDirs.includes(entry.name)) continue;
        walk(abs);
        continue;
      }
      const rel = relative(root, abs).split(sep).join('/');
      if (compiled.skipPaths.length && matchesAny(rel, compiled.skipPaths)) continue;
      if (entry.isSymbolicLink()) {
        files += 1;
        findings.push(...scanText(rel, null, compiled));
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      const buf = readFileSync(abs);
      findings.push(...scanText(rel, isBinary(buf) ? null : buf.toString('utf8'), compiled));
    }
  };
  if (lstatSync(root).isFile()) {
    const buf = readFileSync(root);
    return { files: 1, findings: scanText(root, isBinary(buf) ? null : buf.toString('utf8'), compiled) };
  }
  if (!statSync(root).isDirectory()) throw new Error(`${root} is not a directory`);
  walk(root);
  return { files, findings };
}

/** Group findings by file for reports: [[file, findings[]], ...] sorted by path. */
export function groupByFile(findings) {
  const by = new Map();
  for (const f of findings) {
    if (!by.has(f.file)) by.set(f.file, []);
    by.get(f.file).push(f);
  }
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------------------
// gitleaks config generation — the same rules, for the second engine
// ---------------------------------------------------------------------------

function tomlString(s) {
  // TOML literal strings cannot contain "'"; fall back to a basic string.
  if (!s.includes("'") && !s.includes('\n')) return `'''${s}'''`;
  return JSON.stringify(s);
}

/**
 * Translate a JS regex source into RE2 (gitleaks) syntax, or null if it uses
 * a construct RE2 lacks (lookaround, backreferences). Rules that can't be
 * expressed stay JS-only; the export reports which.
 */
export function toRe2(source, flags) {
  if (/\(\?<?[=!]/.test(source) || /\\[1-9]/.test(source)) return null;
  return (flags.includes('i') ? '(?i)' : '') + source;
}

/**
 * gitleaks TOML for the given compiled rule sets: gitleaks' own default rules
 * plus every expressible rule here. `regex` rules translate directly (unless
 * they use `require`/`entropy` or lookaround); `terms` keep their segment
 * semantics; email/ipv4/hashedToken stay JS-only (their allow logic is not
 * expressible as an RE2 allowlist).
 */
export function toGitleaksToml(compiled, { title = 'RunHQ Community leak rules' } = {}) {
  const lines = [
    '# Generated by scripts/lib/communityLeakScan.mjs (toGitleaksToml). Do not edit by hand:',
    '# change the leak rule set and regenerate.',
    `title = ${tomlString(title)}`,
    '',
    '[extend]',
    'useDefault = true',
    '',
  ];
  const skipped = [];
  for (const rule of compiled.rules) {
    let regex = null;
    let allow = [];
    // `require`/`entropy` filters have no gitleaks equivalent: such rules stay
    // JS-only rather than run with different semantics in the second engine.
    if (rule.kind === 'regex' && rule.gitleaks && !rule.require.length && !rule.entropy) {
      regex = toRe2(rule.pattern, rule.flags);
      allow = rule.allowSources.map((a) => toRe2(`^(?:${a})$`, rule.flags));
      if (allow.some((a) => a === null)) regex = null;
    } else if (rule.kind === 'terms') {
      // Segment terms keep the JS engine's identifier-segment semantics in
      // RE2 (no lookaround): the term starts a token or a camelCase hump and
      // is not followed by more lower-case letters ("fooBar" contains the
      // segment "foo"; "foobar" does not).
      const segAlts = [...rule.segmentTerms].map((t) => {
        const camel = /[a-z]/.test(t[0]) ? `|[a-z0-9]${t[0].toUpperCase()}(?i:${t.slice(1)})` : '';
        return `(?:(?:^|[^A-Za-z0-9])(?i:${t})${camel})(?:[^a-z]|$)`;
      });
      const subAlts = rule.substringTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const phraseAlts = rule.phraseRes.map(({ re }) => `(?i:${re.source})`);
      regex = [...segAlts, ...subAlts, ...phraseAlts].join('|');
    }
    if (regex === null) {
      skipped.push(rule.id);
      continue;
    }
    lines.push('[[rules]]', `id = ${tomlString(rule.id)}`, `description = ${tomlString(rule.description)}`, `regex = ${tomlString(regex)}`);
    if (allow.length) {
      lines.push('[[rules.allowlists]]', "regexTarget = 'match'", `regexes = [${allow.map(tomlString).join(', ')}]`);
    }
    lines.push('');
  }
  if (compiled.skipPaths.length) {
    lines.push('[[allowlists]]', "description = 'Paths the leak rule set skips (skipPaths)'");
    lines.push(`paths = [${compiled.skipPaths.map((g) => tomlString(globToRe2Path(g))).join(', ')}]`, '');
  }
  return { toml: lines.join('\n'), jsOnlyRules: skipped };
}

function globToRe2Path(glob) {
  // pathGlob compiles to non-capturing groups and classes only: valid RE2.
  return globToRegExp(glob).source;
}
