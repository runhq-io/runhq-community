/**
 * SPDX license expressions: parse and evaluate against a policy (no dependencies).
 *
 * Grammar (SPDX 2.3 Annex D, the parts npm packages use):
 *   expr     := and ( "OR" and )*
 *   and      := with ( "AND" with )*
 *   with     := atom ( "WITH" exceptionId )?
 *   atom     := licenseId "+"? | "(" expr ")"
 * Operators are case-insensitive; precedence WITH > AND > OR.
 */

export function tokenize(input) {
  const tokens = [];
  const re = /\s*(\(|\)|[A-Za-z0-9.+:-]+)\s*/gy;
  let m;
  let pos = 0;
  while (pos < input.length) {
    re.lastIndex = pos;
    m = re.exec(input);
    if (!m) throw new Error(`unexpected character at ${pos} in "${input}"`);
    tokens.push(m[1]);
    pos = re.lastIndex;
  }
  return tokens;
}

/** Parse to an AST: { license, plus } | { with: [node, exception] } | { and: [a, b] } | { or: [a, b] }. */
export function parseSpdx(input) {
  const tokens = tokenize(String(input).trim());
  if (!tokens.length) throw new Error('empty license expression');
  let i = 0;
  const peekOp = () => (i < tokens.length ? tokens[i].toUpperCase() : null);
  const atom = () => {
    const t = tokens[i];
    if (t === undefined) throw new Error(`unexpected end of "${input}"`);
    if (t === '(') {
      i += 1;
      const e = orExpr();
      if (tokens[i] !== ')') throw new Error(`missing ")" in "${input}"`);
      i += 1;
      return e;
    }
    if (t === ')' || ['AND', 'OR', 'WITH'].includes(t.toUpperCase())) throw new Error(`unexpected "${t}" in "${input}"`);
    i += 1;
    return t.endsWith('+') ? { license: t.slice(0, -1), plus: true } : { license: t, plus: false };
  };
  const withExpr = () => {
    const a = atom();
    if (peekOp() === 'WITH') {
      i += 1;
      const ex = tokens[i];
      if (!ex || ex === '(' || ex === ')') throw new Error(`missing exception after WITH in "${input}"`);
      i += 1;
      return { with: [a, ex] };
    }
    return a;
  };
  const andExpr = () => {
    let a = withExpr();
    while (peekOp() === 'AND') {
      i += 1;
      a = { and: [a, withExpr()] };
    }
    return a;
  };
  const orExpr = () => {
    let a = andExpr();
    while (peekOp() === 'OR') {
      i += 1;
      a = { or: [a, andExpr()] };
    }
    return a;
  };
  const ast = orExpr();
  if (i !== tokens.length) throw new Error(`trailing "${tokens.slice(i).join(' ')}" in "${input}"`);
  return ast;
}

/**
 * Evaluate an AST under a policy { allowed:Set, denied:Set, exceptions:Set, aliases:{} }.
 * Returns 'allowed' | 'denied' | 'unknown' using three-valued logic:
 * OR is allowed if any branch is; AND only if all are; anything not explicitly
 * allowed or denied is unknown (and fails the check).
 */
export function evaluate(ast, policy) {
  if (ast.or) {
    const r = ast.or.map((n) => evaluate(n, policy));
    if (r.includes('allowed')) return 'allowed';
    return r.includes('unknown') ? 'unknown' : 'denied';
  }
  if (ast.and) {
    const r = ast.and.map((n) => evaluate(n, policy));
    if (r.includes('denied')) return 'denied';
    return r.every((x) => x === 'allowed') ? 'allowed' : 'unknown';
  }
  if (ast.with) {
    const base = evaluate(ast.with[0], policy);
    if (base !== 'allowed') return base;
    return policy.exceptions.has(ast.with[1]) ? 'allowed' : 'unknown';
  }
  const id = policy.aliases[ast.license] ?? ast.license;
  if (policy.allowed.has(id)) return 'allowed';
  if (ast.plus) {
    // "X+" = X or any later version: the "-or-later" identifier decides.
    const later = `${id.replace(/-(?:only|or-later)$/, '')}-or-later`;
    if (policy.allowed.has(later)) return 'allowed';
    if (policy.denied.has(later)) return 'denied';
    return 'unknown';
  }
  return policy.denied.has(id) ? 'denied' : 'unknown';
}

export function compilePolicy(raw) {
  for (const k of ['allowed', 'denied', 'exceptions']) {
    if (!Array.isArray(raw[k])) throw new Error(`license policy: "${k}" must be an array`);
  }
  const allowed = new Set(raw.allowed);
  for (const d of raw.denied) if (allowed.has(d)) throw new Error(`license policy: "${d}" is both allowed and denied`);
  return {
    allowed,
    denied: new Set(raw.denied),
    exceptions: new Set(raw.exceptions),
    aliases: raw.aliases ?? {},
    reviewed: raw.reviewed ?? {},
  };
}

/** Verdict for one package's declared license string. */
export function checkLicense(name, version, declared, policy) {
  const reviewed = policy.reviewed[`${name}@${version}`];
  if (reviewed) {
    if (typeof reviewed.license !== 'string' || typeof reviewed.why !== 'string') throw new Error(`license policy: reviewed ${name}@${version} needs "license" and "why"`);
    if (reviewed.declared !== undefined && reviewed.declared !== declared) {
      return { verdict: 'unknown', reason: `reviewed entry expects declared "${reviewed.declared}", package now declares "${declared}"` };
    }
    return checkLicense(name, version, reviewed.license, { ...policy, reviewed: {} });
  }
  if (!declared || declared === 'Unknown') return { verdict: 'unknown', reason: 'no license declared' };
  let ast;
  try {
    // Whole-string aliases first: some packages declare non-SPDX prose ("Apache 2.0").
    ast = parseSpdx(policy.aliases[declared] ?? declared);
  } catch (err) {
    return { verdict: 'unknown', reason: `not an SPDX expression: ${err.message}` };
  }
  const verdict = evaluate(ast, policy);
  return { verdict, reason: verdict === 'allowed' ? '' : `${verdict} under the AGPL-3.0 compatibility policy` };
}
