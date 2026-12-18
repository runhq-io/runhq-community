/**
 * Every WebSocket message the server can send, run through JobPrivacy.filterMessage with a browser job's id put in
 * every place the message can carry one. A member of the workspace (the team reads browser jobs) gets it whole, its
 * job records marked with whose browser the job uses. A caller who is no member must get nothing of it — the message
 * refused, the job's record redacted, or the reference cleared — unless that exact place is one the privacy policy
 * names as public. Deny by default: a message type added later is covered with no change here.
 *
 * The message types are DERIVED, never listed by hand:
 *  - the protocol: every member of `ServerMessage` (packages/protocol), with its shape from the type checker, nested
 *    records (Job, Todo, Channel, ChatMessage…) included;
 *  - the server's code: every object literal with a `type` passed to a WebSocket send (`broadcast`, `sendToUser`,
 *    `broadcastToAgentViewers`, …), with its shape from the literal (many are sent `as any`, outside the union).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import Database from 'better-sqlite3';
import { JobPrivacy } from './JobPrivacy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverSrc = path.resolve(here, '../..');
const protocolIndex = path.resolve(here, '../../../../packages/protocol/src/index.ts');

const JOB = 'job_private_1';
const CHANNEL = 'ch_private_1';
const SESSION = 'terminal-private-1';
const PRIVATE_IDS = [JOB, CHANNEL, SESSION];
const SECRET = 'S3CRET-content';

/** A message's shape: every leaf string slot (where an id could go), by path; `[]` marks an array element. */
interface Shape { type: string; source: string; sample: Record<string, unknown>; slots: string[][] }

const SEND_FUNCTIONS = new Set(['broadcast', 'sendToUser', 'broadcastToAgentViewers', 'broadcastToPermitted', 'broadcastToRoomViewers', 'send', 'sendFiltered']);

/** Every member of ServerMessage, from the protocol's types. */
function protocolShapes(): Shape[] {
  const program = ts.createProgram([protocolIndex], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: true, noEmit: true });
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(protocolIndex)!;
  let alias: ts.TypeAliasDeclaration | undefined;
  file.forEachChild((n) => { if (ts.isTypeAliasDeclaration(n) && n.name.text === 'ServerMessage') alias = n; });
  if (!alias) throw new Error('ServerMessage not found in the protocol');
  const union = checker.getTypeAtLocation(alias.name);
  const members = union.isUnion() ? union.types : [union];
  const shapes: Shape[] = [];
  for (const member of members) {
    const typeProp = member.getProperty('type');
    if (!typeProp) continue;
    const typeType = checker.getTypeOfSymbol(typeProp);
    const literals = (typeType.isUnion() ? typeType.types : [typeType]).filter((t): t is ts.StringLiteralType => t.isStringLiteral());
    for (const lit of literals) {
      const slots: string[][] = [];
      const sample = sampleOf(checker, member, [], slots, 0) as Record<string, unknown>;
      sample.type = lit.value;
      shapes.push({ type: lit.value, source: 'protocol', sample, slots: slots.filter((s) => !(s.length === 1 && s[0] === 'type')) });
    }
  }
  return shapes;
}

function sampleOf(checker: ts.TypeChecker, type: ts.Type, at: string[], slots: string[][], depth: number): unknown {
  if (type.isUnion()) {
    const real = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    const stringish = real.find((t) => t.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral));
    if (stringish && !real.every((t) => t.isStringLiteral())) return sampleOf(checker, stringish, at, slots, depth);
    if (real.length && real.every((t) => t.isStringLiteral())) return (real[0] as ts.StringLiteralType).value;
    return real.length ? sampleOf(checker, real[0], at, slots, depth) : null;
  }
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) {
    slots.push(at);
    return SECRET;
  }
  if (type.isStringLiteral()) return type.value;
  if (type.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) return 1;
  if (type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return true;
  if (depth > 4) return null;
  if (checker.isArrayType(type)) {
    const elem = checker.getTypeArguments(type as ts.TypeReference)[0];
    return [sampleOf(checker, elem, [...at, '[]'], slots, depth + 1)];
  }
  if (type.flags & ts.TypeFlags.Object) {
    const name = type.getSymbol()?.getName();
    if (name === 'Date') return 0;
    const out: Record<string, unknown> = {};
    for (const prop of type.getProperties()) {
      const decl = prop.valueDeclaration ?? prop.declarations?.[0];
      if (!decl) continue;
      const propType = checker.getTypeOfSymbolAtLocation(prop, decl);
      if (propType.getCallSignatures().length) continue;
      out[prop.getName()] = sampleOf(checker, propType, [...at, prop.getName()], slots, depth + 1);
    }
    // An index signature (a record keyed by id) is a place an id can go too.
    if (type.getStringIndexType()) {
      slots.push([...at, '{key}']);
    }
    return out;
  }
  return null;
}

/** Every `{ type: '…', … }` literal the server's code hands to a WebSocket send. */
function codeShapes(): Shape[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); }
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) files.push(p);
    }
  };
  walk(serverSrc);
  const shapes: Shape[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/\b(broadcast|sendToUser|broadcastTo\w+|send)\(/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '';
        if (SEND_FUNCTIONS.has(callee)) {
          for (const arg of n.arguments) {
            const lit = unwrap(arg);
            if (!lit || !ts.isObjectLiteralExpression(lit)) continue;
            const typeProp = lit.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'type');
            if (!typeProp || !ts.isStringLiteralLike(typeProp.initializer)) continue;
            const slots: string[][] = [];
            const sample = literalSample(lit, sf, [], slots) as Record<string, unknown>;
            shapes.push({ type: typeProp.initializer.text, source: `${path.relative(serverSrc, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, sample, slots });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return shapes;
}

function unwrap(e: ts.Expression): ts.Expression | null {
  let cur: ts.Expression = e;
  while (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
  return cur;
}

function literalSample(lit: ts.ObjectLiteralExpression, sf: ts.SourceFile, at: string[], slots: string[][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of lit.properties) {
    if (ts.isSpreadAssignment(p)) continue;
    const name = p.name?.getText(sf).replace(/^['"]|['"]$/g, '');
    if (!name) continue;
    if (ts.isPropertyAssignment(p)) {
      const init = unwrap(p.initializer);
      if (name === 'type' && init && ts.isStringLiteralLike(init)) { out.type = init.text; continue; }
      if (init && ts.isObjectLiteralExpression(init)) { out[name] = literalSample(init, sf, [...at, name], slots); continue; }
    }
    // A value computed at runtime: any string could be there, an id included.
    slots.push([...at, name]);
    out[name] = SECRET;
  }
  return out;
}

function setAt(obj: unknown, at: string[], value: string): unknown {
  const copy = structuredClone(obj) as Record<string, unknown>;
  let cur: unknown = copy;
  for (let i = 0; i < at.length; i++) {
    const seg = at[i];
    const last = i === at.length - 1;
    if (seg === '[]') {
      const arr = cur as unknown[];
      if (last) arr[0] = value; else cur = arr[0];
    } else if (seg === '{key}') {
      (cur as Record<string, unknown>)[value] = SECRET;
    } else if (last) {
      (cur as Record<string, unknown>)[seg] = value;
    } else {
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return copy;
}

function getAt(obj: unknown, at: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of at) {
    if (cur == null) return undefined;
    cur = seg === '[]' ? (cur as unknown[])[0] : (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

describe('every WebSocket message about a browser job', () => {
  let privacy: JobPrivacy;
  let shapes: Shape[];

  beforeAll(() => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
    privacy = new JobPrivacy(sqlite);
    privacy.attach({
      channelOf: (id) => (id === JOB ? CHANNEL : null),
      jobOfTerminal: (sid) => (sid === SESSION ? JOB : null),
      jobOfChannel: (ch) => (ch === CHANNEL ? JOB : null),
    });
    privacy.makePrivate(JOB, 'charlie', 'browser');
    shapes = [...protocolShapes(), ...codeShapes()];
  }, 120_000);

  it('finds the messages (the derivation itself works)', () => {
    const types = new Set(shapes.map((s) => s.type));
    // A floor, not a list: the protocol alone declares well over a hundred message types.
    expect(types.size).toBeGreaterThan(100);
    expect(shapes.some((s) => s.source !== 'protocol')).toBe(true);
  });

  it('refuses, redacts or clears every place a browser job’s id can go, for a caller who is no member', () => {
    const leaks: string[] = [];
    let checked = 0;
    for (const shape of shapes) {
      for (const slot of shape.slots) {
        for (const id of PRIVATE_IDS) {
          const msg = setAt(shape.sample, slot, id) as Record<string, unknown>;
          const shown = privacy.filterMessage(msg, null);
          checked++;
          if (shown === null) continue;
          const where = `${shape.type} (${shape.source}) at ${slot.join('.')} = ${id}`;
          // A public reference the policy names: the id may stay (or be cleared), nothing else changes.
          if (privacy.isPublicReference(String(msg.type), slot)) continue;
          // A record of the job itself: redacted to what any teammate may see of it.
          const parent = slot.slice(0, -1);
          if (slot[slot.length - 1] === 'id' && id === JOB) {
            const record = getAt(shown, parent) as Record<string, unknown> | undefined;
            if (record && record.browserOf === 'charlie' && !JSON.stringify(record).includes(`"objective":"${SECRET}"`)) {
              const expected = privacy.redact(getAt(msg, parent) as never);
              if (JSON.stringify(record) === JSON.stringify(expected)) continue;
            }
          }
          // The id was cleared from where it was.
          if (!JSON.stringify(shown).includes(id)) continue;
          leaks.push(where);
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(leaks).toEqual([]);
  });

  it('its member and every teammate get every message whole', () => {
    for (const who of ['charlie', 'dave']) {
      for (const shape of shapes) {
        for (const slot of shape.slots) {
          const msg = setAt(shape.sample, slot, CHANNEL);
          expect(privacy.filterMessage(msg, who)).toEqual(msg);
        }
      }
    }
  });

  it('marks a record of the job with whose browser it uses, for a teammate', () => {
    const job = { id: JOB, serverId: 's', projectId: 'p', name: 'Export users', objective: SECRET, status: 'working' };
    const shown = privacy.filterMessage({ type: 'job:updated', job }, 'dave') as { job: Record<string, unknown> };
    expect(shown.job).toMatchObject({ objective: SECRET, browserOf: 'charlie' });
  });

  it('a message about no private job reaches everyone untouched (the same object)', () => {
    for (const shape of shapes) {
      expect([shape.type, shape.source, privacy.filterMessage(shape.sample, 'dave') === shape.sample, JSON.stringify(shape.sample)]).toEqual([shape.type, shape.source, true, JSON.stringify(shape.sample)]);
    }
  });
});
