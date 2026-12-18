/**
 * The doors of the raw HTTP server (before Hono), read from the source with the TypeScript parser: what the privacy
 * registries' RAW_PRIVACY classes are checked against (privacy.registry.test.ts for the shared doors, and each
 * edition's own for its doors).
 *
 * Test support only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Every non-test source file of the server. */
function sourceFiles(dir = path.resolve(here, '../..')): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** Whether a call hands on the raw request (`req`, or an object carrying it). */
function passesReq(call: ts.CallExpression): boolean {
  return call.arguments.some((a) => (ts.isIdentifier(a) && a.text === 'req')
    || (ts.isObjectLiteralExpression(a) && a.properties.some((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer) && p.initializer.text === 'req')));
}

/** The calls in `body` (nested functions included) that hand on the raw request, or answer the raw socket. */
function rawDispatches(body: ts.Node, sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (passesReq(n)) out.add(callee.getText(sf));
      else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'socket' && ['write', 'end', 'destroy', 'pipe'].includes(callee.name.text)) out.add(callee.getText(sf));
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}


/** The function a name stands for in `sf`: a `const name = (…) => …` / `function name(…)` at any depth. */
function findDeclaration(sf: ts.SourceFile, name: string): ts.Node | null {
  let hit: ts.Node | null = null;
  const visit = (n: ts.Node) => {
    if (hit) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && ts.isFunctionLike(n.initializer)) hit = n.initializer;
    else if (ts.isFunctionDeclaration(n) && n.name?.text === name) hit = n;
    else ts.forEachChild(n, visit);
  };
  visit(sf);
  return hit;
}

/**
 * Every door of the raw HTTP server, before Hono: what `handleHttpRequest` (server.ts) hands the request to, what each
 * `'upgrade'` listener in any source file hands it to (or answers its socket with), and each `/__preview/*` endpoint.
 * Keyed by the file's path under src/, so an edition's doors (`ee/…`) are told apart from the shared ones.
 */
export function realRawDoors(): Set<string> {
  const src = path.resolve(here, '../..');
  const doors = new Set<string>();
  let httpHandlers = 0;
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('handleHttpRequest') && !text.includes("'upgrade'") && !text.includes('/__preview/')) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    const rel = path.relative(src, file).split(path.sep).join('/');
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'handleHttpRequest' && n.initializer && ts.isFunctionLike(n.initializer)) {
        httpHandlers++;
        for (const d of rawDispatches(n.initializer, sf)) doors.add(`${rel} http: ${d}`);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'on'
        && n.arguments[0] && ts.isStringLiteral(n.arguments[0]) && n.arguments[0].text === 'upgrade') {
        let listener: ts.Node = n.arguments[1]!;
        // A listener passed by name (`server.on('upgrade', onUpgrade)`): judged by the function it names, in this file.
        const named = ts.isIdentifier(listener) ? listener.text : null;
        if (named) {
          const decl = findDeclaration(sf, named);
          if (decl) listener = decl;
        }
        const found = rawDispatches(listener, sf);
        // A listener that neither hands the request on nor answers the socket still is a door: it must be named — by
        // its function's name when it has one, so the key does not move with the file's line numbers.
        if (found.size === 0) doors.add(`${rel} upgrade: ${named ? `(the listener ${named})` : `(a listener at line ${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1})`}`);
        for (const d of found) doors.add(`${rel} upgrade: ${d}`);
      }
      // The /__preview/* router: `req.method === 'M' && urlPath === '/__preview/…'`.
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && rel.endsWith('routes/preview-internal.ts')) {
        const sides = [n.left, n.right];
        const method = sides.find((e): e is ts.BinaryExpression => ts.isBinaryExpression(e) && e.left.getText(sf) === 'req.method' && ts.isStringLiteral(e.right));
        const route = sides.find((e): e is ts.BinaryExpression => ts.isBinaryExpression(e) && e.left.getText(sf) === 'urlPath' && ts.isStringLiteral(e.right));
        if (method && route) doors.add(`${(method.right as ts.StringLiteral).text} ${(route.right as ts.StringLiteral).text}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  if (httpHandlers !== 1) throw new Error(`expected one handleHttpRequest, found ${httpHandlers}`);
  return doors;
}
