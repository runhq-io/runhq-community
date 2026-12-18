import { createECDH, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  compileRuleSet,
  loadPublicRules,
  mergeCompiled,
  redact,
  scanText,
  scanTree,
  selectRules,
  shannonEntropy,
  toGitleaksToml,
} from './communityLeakScan.mjs';

/*
 * Every sensitive-looking fixture below is ASSEMBLED AT RUNTIME (joined parts,
 * random bytes, freshly generated keys), so this file itself contains nothing
 * the scanners would flag — it ships in the public tree and is scanned too.
 */
const at = '@';
const dot = (...p: string[]) => p.join('.');
const rand = (n: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') =>
  Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');

const PUBLIC = loadPublicRules();
const rulesHit = (text: string, compiled = PUBLIC, file = 'src/x.ts') => scanText(file, text, compiled).map((f: { rule: string }) => f.rule);

describe('public rule set', () => {
  it('compiles', () => {
    expect(PUBLIC.rules.length).toBeGreaterThan(15);
  });

  it('flags RunHQ hosted hosts but allows the signup link and the security contact', () => {
    const app = `https://${dot('app', 'runhq', 'io')}/x`;
    expect(rulesHit(`fetch("${app}")`)).toContain('runhq-host');
    expect(rulesHit(`const h = '${dot('preview', 'runhq', 'io')}'`)).toContain('runhq-host');
    const signup = `https://${dot('runhq', 'io')}/signup?utm_source=oss&utm_content=add_server`;
    expect(rulesHit(`<a href="${signup}">`)).toEqual([]);
    const security = `security${at}${dot('runhq', 'io')}`;
    expect(rulesHit(`mail ${security}`)).toEqual([]);
    // The org name on GitHub is not a hostname.
    expect(rulesHit('github.com/runhq-io/runhq')).toEqual([]);
  });

  it('flags e-mail addresses except reserved domains, git remotes and GitHub noreply', () => {
    expect(rulesHit(`"${['jane.doe', dot('gmail', 'com')].join(at)}"`)).toEqual(['email-address']);
    expect(rulesHit(`${['a', dot('example', 'com')].join(at)} ${['b', dot('mail', 'example', 'org')].join(at)} ${['c', dot('x', 'test')].join(at)}`)).toEqual([]);
    expect(rulesHit(`${['git', dot('github', 'com')].join(at)}:o/r.git`)).toEqual([]);
    expect(rulesHit(`${['123+bot', dot('users', 'noreply', 'github', 'com')].join(at)}`)).toEqual([]);
    expect(rulesHit('"@scope/pkg@1.2.3" react@18.3.1')).toEqual([]);
  });

  it('flags public IPv4 but not documentation/private/special ranges, versions or UA tokens', () => {
    expect(rulesHit(`host ${[93, 184, 216, 34].join('.')}`)).toEqual(['public-ipv4']);
    for (const ip of ['192.0.2.10', '198.51.100.7', '203.0.113.9', '10.1.2.3', '172.16.0.1', '192.168.1.1', '127.0.0.1', '0.0.0.0', '169.254.169.254', '100.64.0.1']) {
      expect(rulesHit(`ip ${ip}`), ip).toEqual([]);
    }
    expect(rulesHit('v1.2.3.4.5 and 01.02.03.04 and 300.1.1.1')).toEqual([]);
    expect(rulesHit(`Chrome/${[131, 0, 0, 0].join('.')} Safari`)).toEqual([]);
  });

  it('flags a public IPv4 written with dashes as a hostname label (wildcard DNS: sslip.io, nip.io)', () => {
    const dashed = (o: number[], host: string) => `https://${o.join('-')}.${host}/`;
    expect(rulesHit(dashed([93, 184, 216, 34], dot('sslip', 'io')))).toEqual(['public-ipv4']);
    expect(rulesHit(dashed([93, 184, 216, 34], dot('nip', 'io')))).toEqual(['public-ipv4']);
    expect(rulesHit(dashed([203, 0, 113, 10], dot('sslip', 'io')))).toEqual([]);
    expect(rulesHit(dashed([10, 0, 0, 1], dot('nip', 'io')))).toEqual([]);
    // Dashed numbers that are not a hostname label stay out: dates, ranges, phone numbers.
    expect(rulesHit('2026-12-17 and 1-2-3-4 and call 1-800-555-1234')).toEqual([]);
    expect(rulesHit('build 93-184-216-34-5.example')).toEqual([]);
  });

  it('reads a dotted number after § as a section number, not an address', () => {
    const fourPart = [2, 5, 5, 1].join('.');
    expect(rulesHit(`deprecated (RFC 4291 §${fourPart})`)).toEqual([]);
    expect(rulesHit(`see § ${fourPart}`)).toEqual([]);
    expect(rulesHit(`resolves to ${fourPart}`)).toEqual(['public-ipv4']);
  });

  it('allows exactly the two addresses bordering 172.16.0.0/12, nothing else nearby', () => {
    expect(rulesHit(`ip ${[172, 15, 0, 1].join('.')} ip ${[172, 32, 0, 1].join('.')}`)).toEqual([]);
    expect(rulesHit(`ip ${[172, 15, 0, 2].join('.')}`)).toEqual(['public-ipv4']);
    expect(rulesHit(`ip ${[172, 32, 0, 2].join('.')}`)).toEqual(['public-ipv4']);
  });

  it('allows exactly the first address past 127.0.0.0/8, nothing else nearby', () => {
    expect(rulesHit(`ip ${[128, 0, 0, 1].join('.')}`)).toEqual([]);
    expect(rulesHit(`ip ${[128, 0, 0, 2].join('.')}`)).toEqual(['public-ipv4']);
  });

  it("allows Claude's commit address and the npm deprecation contact, not their domains", () => {
    expect(rulesHit(`Co-Authored-By: Claude <${['noreply', dot('anthropic', 'com')].join(at)}>`)).toEqual([]);
    expect(rulesHit(`contacting ${['i', dot('izs', 'me')].join(at)}`)).toEqual([]);
    expect(rulesHit(`${['someone', dot('anthropic', 'com')].join(at)}`)).toEqual(['email-address']);
    expect(rulesHit(`${['isaac', dot('izs', 'me')].join(at)}`)).toEqual(['email-address']);
  });

  it('flags a private key with material but not code that checks for a PEM header', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(rulesHit(`const k = \`${pem}\`;`)).toContain('private-key');
    expect(rulesHit(`const k = ${JSON.stringify(pem)};`)).toContain('private-key');
    const header = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
    expect(rulesHit(`if (!key.includes('${header}')) throw new Error('no key');`)).toEqual([]);
  });

  it.each([
    ['llm-api-key', () => `sk-${['ant', 'api03'].join('-')}-${rand(40)}9`],
    ['github-token', () => `gh${'p'}_${rand(36)}`],
    ['aws-access-key-id', () => `AKIA${rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')}`],
    ['google-api-key', () => `AIza${rand(35)}`],
    ['stripe-secret', () => ['sk', 'live', rand(24)].join('_')],
    ['runhq-server-token', () => ['bxt', rand(24)].join('_')],
    ['npm-token', () => `npm_${rand(36)}`],
    ['jwt', () => [{ alg: 'HS256' }, { sub: 'u' }].map((o) => Buffer.from(JSON.stringify(o)).toString('base64url')).concat(rand(43)).join('.')],
  ])('flags a %s and redacts it in the report', (rule, make) => {
    const secret = make();
    const findings = scanText('src/x.ts', `const v = "${secret}";`, PUBLIC);
    const f = findings.find((x: { rule: string }) => x.rule === rule);
    expect(f, `${rule} on ${secret.slice(0, 6)}…`).toBeDefined();
    expect(f.match).not.toContain(secret);
  });

  it('flags Stripe object ids only when they look generated', () => {
    expect(rulesHit(`id: "${['cus', `Q${rand(12)}7x`].join('_')}"`)).toContain('stripe-object-id');
    expect(rulesHit('const sub_conversation_id = 1; price_lookup_tables')).toEqual([]);
  });

  it('flags a VAPID public key, a GA id and a Cloudflare id', () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const vapid = ecdh.getPublicKey().toString('base64url');
    expect(vapid).toHaveLength(87);
    expect(rulesHit(`VITE_VAPID_PUBLIC_KEY=${vapid}`)).toContain('vapid-public-key');
    expect(rulesHit(`gtag('config', '${'G-'}${'4B7XQ2M9KZ'}')`)).toContain('google-analytics-id');
    expect(rulesHit("gtag('config', 'G-XXXXXXXXXX')")).toEqual([]);
    expect(rulesHit(`zone_id = "${randomBytes(16).toString('hex')}"`)).toContain('cloudflare-id');
  });

  it('flags high-entropy literals assigned to secret-named keys only', () => {
    expect(rulesHit(`const apiKey = "${randomBytes(24).toString('base64url')}9";`)).toContain('secret-assignment');
    expect(rulesHit('const tokenType = "bearer-token-for-the-session";')).toEqual([]);
  });

  it('reads a letters-only value as an identifier, not a secret', () => {
    const key = ['password', 'changed'].join('_');
    expect(rulesHit(`${key}: '${['security', 'Activity', 'Password', 'Changed'].join('')}',`)).toEqual([]);
    expect(rulesHit(`${key}: '${['security', 'Activity', 'Passw0rd', 'Changed'].join('')}',`)).toContain('secret-assignment');
  });

  it('flags inline scanner suppressions', () => {
    expect(rulesHit(`const x = 1; // ${['gitleaks', 'allow'].join(':')}`)).toEqual(['scanner-suppression']);
  });

  it('the public rule file scanned by itself is clean (it must ship in the public tree)', () => {
    const r = scanTree(new URL('./leakRules.public.json', import.meta.url).pathname, PUBLIC);
    expect(r.findings).toEqual([]);
  });
});

describe('rule kinds (synthetic rule sets)', () => {
  const terms = compileRuleSet({
    version: 1,
    rules: [
      { id: 'names', kind: 'terms', description: 'names', terms: ['zorblax', 'qa', 'ünïcode'], phrases: ['acme widgets'] },
      { id: 'hashed', kind: 'hashedToken', description: 'secret uuid', token: '\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b', sha256: [createHash('sha256').update('11111111-2222-4333-8444-555555555555').digest('hex')] },
    ],
  }, 'synthetic');

  it('matches terms per identifier segment, case-insensitively', () => {
    for (const s of ['zorblax', 'Zorblax', 'ZORBLAX_KEY', 'goZorblax', 'zorblaxApp', 'zorblax-new', 'app.zorblax.example']) {
      expect(scanText('f', s, terms).map((f: { rule: string }) => f.rule), s).toEqual(['names']);
    }
    for (const s of ['zorblaxed', 'notzorblax', 'qanda', 'aQuality']) {
      expect(scanText('f', s, terms), s).toEqual([]);
    }
    expect(scanText('f', 'QA team', terms)).toHaveLength(1);
  });

  it('matches non-ASCII terms as substrings and phrases across separators', () => {
    expect(scanText('f', 'xünïcodey', terms)).toHaveLength(1);
    expect(scanText('f', 'Acme-Widgets Inc', terms)).toHaveLength(1);
    expect(scanText('f', 'acme_widgets', terms)).toHaveLength(1);
  });

  it('matches hashed tokens without the plain value being stored', () => {
    expect(scanText('f', 'id = "11111111-2222-4333-8444-555555555555"', terms).map((f: { rule: string }) => f.rule)).toEqual(['hashed']);
    expect(scanText('f', 'id = "11111111-2222-4333-8444-555555555556"', terms)).toEqual([]);
  });

  it('scans file paths as well as contents', () => {
    const f = scanText('src/zorblax/index.ts', 'export {}', terms);
    expect(f).toHaveLength(1);
    expect(f[0].line).toBe(0);
  });

  it('reports line and column', () => {
    const [f] = scanText('f', 'a\nb\n  zorblax', terms);
    expect([f.line, f.column]).toEqual([3, 3]);
  });

  it.each([
    [{ version: 2, rules: [] }, /version/],
    [{ version: 1, rules: [] }, /non-empty/],
    [{ version: 1, rules: [{ id: 'Bad Id', kind: 'regex', description: 'd', pattern: 'x' }] }, /kebab/],
    [{ version: 1, rules: [{ id: 'a', kind: 'nope', description: 'd' }] }, /kind/],
    [{ version: 1, rules: [{ id: 'a', kind: 'regex', description: 'd', pattern: '(' }] }, /invalid regex/],
    [{ version: 1, rules: [{ id: 'a', kind: 'regex', description: 'd', pattern: 'x*' }] }, /empty string/],
    [{ version: 1, rules: [{ id: 'a', kind: 'regex', description: 'd', pattern: 'x' }, { id: 'a', kind: 'regex', description: 'd', pattern: 'y' }] }, /duplicate/],
    [{ version: 1, rules: [{ id: 'a', kind: 'ipv4', description: 'd', allowCidrs: ['10.0.0.1/8'] }] }, /host bits/],
    [{ version: 1, rules: [{ id: 'a', kind: 'terms', description: 'd', terms: ['Two Words'] }] }, /phrases/],
    [{ version: 1, rules: [{ id: 'a', kind: 'hashedToken', description: 'd', token: 'x', sha256: ['nothex'] }] }, /SHA-256/],
  ])('rejects malformed rule set %#', (raw, msg) => {
    expect(() => compileRuleSet(raw, 't')).toThrow(msg);
  });

  it('refuses duplicate rule ids across merged sets', () => {
    const a = compileRuleSet({ version: 1, rules: [{ id: 'x', kind: 'regex', description: 'd', pattern: 'q' }] }, 'a');
    expect(() => mergeCompiled(a, a)).toThrow(/twice/);
  });
});

describe('gitleaks config generation', () => {
  it('emits RE2-compatible rules, keeps lookaround rules JS-only, extends the defaults', () => {
    const cs = compileRuleSet({
      version: 1,
      rules: [
        { id: 're', kind: 'regex', description: 'r', pattern: 'foo[0-9]+', flags: 'i', allow: ['foo0'] },
        { id: 'look', kind: 'regex', description: 'l', pattern: '(?<!x)bar' },
        { id: 'names', kind: 'terms', description: 'n', terms: ['zorblax'] },
        { id: 'mail', kind: 'email', description: 'e', allowDomains: ['example.com'] },
      ],
    }, 't');
    const { toml, jsOnlyRules } = toGitleaksToml(cs);
    expect(toml).toContain('useDefault = true');
    expect(toml).toContain("regex = '''(?i)foo[0-9]+'''");
    expect(toml).toContain("regexes = ['''(?i)^(?:foo0)$''']");
    expect(toml).toMatch(/id = '''names'''\ndescription = '''n'''\nregex = '''\(\?:\(\?:\^\|\[\^A-Za-z0-9\]\)\(\?i:zorblax\)/);
    expect(jsOnlyRules).toEqual(['look', 'mail']);
  });
});

describe('scanTree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'leakscan-test-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('walks files, skips .git/node_modules, does not text-scan binaries', () => {
    const names = compileRuleSet({ version: 1, rules: [{ id: 'names', kind: 'terms', description: 'n', terms: ['zorblax'] }] }, 't');
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'const zorblax = 1;');
    writeFileSync(join(dir, 'node_modules', 'b.js'), 'zorblax');
    writeFileSync(join(dir, '.git', 'c'), 'zorblax');
    writeFileSync(join(dir, 'src', 'bin.dat'), Buffer.concat([Buffer.from([0, 1, 2, 0xff, 0xfe]), Buffer.from('zorblax')]));
    const r = scanTree(dir, names);
    expect(r.files).toBe(2);
    expect(r.findings.map((f: { file: string }) => f.file)).toEqual(['src/a.ts']);
  });

  it('text-scans a UTF-8 source file even when it holds a NUL (a test of control characters is not a binary)', () => {
    const names = compileRuleSet({ version: 1, rules: [{ id: 'names', kind: 'terms', description: 'n', terms: ['zorblax'] }] }, 't');
    const d = mkdtempSync(join(tmpdir(), 'leakscan-nul-'));
    try {
      // A source file that tests control characters holds a raw NUL, and is still text.
      writeFileSync(join(d, 'scrub.test.ts'), Buffer.concat([Buffer.from("const nul = '"), Buffer.from([0]), Buffer.from("';\nconst owner = 'zorblax';\n")]));
      writeFileSync(join(d, 'raw.ts'), Buffer.concat([Buffer.from("const s = 'a"), Buffer.from([0]), Buffer.from("b'; // zorblax\n")]));
      const r = scanTree(d, names);
      expect(r.findings.map((f: { file: string }) => f.file).sort()).toEqual(['raw.ts', 'scrub.test.ts']);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('helpers', () => {
  it('entropy and redaction', () => {
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy('abcd')).toBe(2);
    expect(redact('abcdefghijkl')).toBe('abcd…kl (12 chars)');
    expect(redact('short')).toBe('*****');
  });

  it('selectRules keeps only matching rules', () => {
    const secrets = selectRules(PUBLIC, (r: { secret: boolean }) => r.secret);
    expect(secrets.rules.length).toBeGreaterThan(5);
    expect(secrets.rules.every((r: { secret: boolean }) => r.secret)).toBe(true);
  });
});
