/**
 * Codex on the RunHQ pool: the `runhq` model provider in Codex's own
 * `$CODEX_HOME/config.toml`, the Codex counterpart of the two gateway keys in
 * Claude Code's `settings.json` (claudeAccounts/claudeGatewayKeys.ts). The cloud
 * edition's pool writes it (`ee/services/inference/RunhqInference.ts`); the
 * shared server reads it (a confined coder's copy, a run that loads no config).
 *
 *   model_provider = "runhq"
 *
 *   [model_providers.runhq]
 *   name = "RunHQ pool"
 *   base_url = "<api>/api/inference/openai/v1"
 *   experimental_bearer_token = "<this workspace's gateway token>"
 *   wire_api = "responses"
 *
 * With a provider of its own Codex never reads `auth.json` for a model call
 * (measured, codex-cli 0.174.0), so the workspace's ChatGPT sign-in, if it has
 * one, stays where it is and is what Codex runs on again once these are out.
 *
 * The file is the person's too (projects and their trust, MCP servers,
 * profiles; Codex writes into it itself), so it is edited, never rewritten:
 * the file is parsed (toml-eslint-parser, which keeps every node's place in
 * the text), only the text of the nodes this owns is replaced, inserted or
 * removed, and the result is parsed again and must say exactly what the old
 * file said plus (or minus) those keys. A file this cannot edit that way is
 * left as it is and the edit refused.
 *
 * Nothing of the person's is lost on the way: a `model_provider` of their own
 * is handed back when the pool's goes in (the caller keeps it) and put back
 * when it comes out, and a `[model_providers.runhq]` this did not write is
 * never replaced: the edit is refused and Codex stays on its own sign-in.
 *
 * A run that loads no config.toml (`--ignore-user-config`) is handed the same
 * provider as `-c` overrides ({@link codexGatewayOverrides}), its token in the
 * environment rather than on argv, where any process could read it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getStaticTOMLValue, parseTOML, type AST } from 'toml-eslint-parser';
import { writeFileAtomic } from '../../utils/writeFileAtomic.js';

/** The provider id in `model_providers` and `model_provider`. */
export const CODEX_GATEWAY_PROVIDER = 'runhq';
const PROVIDER_NAME = 'RunHQ pool';
/** The variable a `-c` run reads its token from (`env_key`). */
export const CODEX_GATEWAY_TOKEN_ENV = 'RUNHQ_CODEX_GATEWAY_TOKEN';

export interface CodexGateway {
  baseUrl: string;
  token: string;
}

/** Codex's config could not be read or edited as TOML; it is left as it was. */
export class CodexConfigError extends Error {
  override name = 'CodexConfigError';
}

type TomlTable = Record<string, unknown>;

function configPath(codexHome: string): string {
  return path.join(codexHome, 'config.toml');
}

function providerTable(gateway: CodexGateway): TomlTable {
  return { name: PROVIDER_NAME, base_url: gateway.baseUrl, experimental_bearer_token: gateway.token, wire_api: 'responses' };
}

/** A TOML basic string: JSON's escapes are TOML's, bar DEL, which TOML wants escaped too. */
function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/g, '\\u007F');
}

const PROVIDER_KEYS = new Set(Object.keys(providerTable({ baseUrl: '', token: '' })));

/** A `runhq` provider this wrote for this gateway, whatever its token (a renewal replaces it). */
function isOurs(provider: unknown, gateway: CodexGateway): boolean {
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return false;
  const table = provider as TomlTable;
  return Object.keys(table).every((key) => PROVIDER_KEYS.has(key))
    && table.name === PROVIDER_NAME && table.base_url === gateway.baseUrl && table.wire_api === 'responses' && typeof table.experimental_bearer_token === 'string';
}

function renderProvider(gateway: CodexGateway): string {
  const lines = Object.entries(providerTable(gateway)).map(([key, value]) => `${key} = ${tomlString(value as string)}`);
  return `[model_providers.${CODEX_GATEWAY_PROVIDER}]\n${lines.join('\n')}\n`;
}

const PROVIDER_LINE = `model_provider = ${tomlString(CODEX_GATEWAY_PROVIDER)}`;

interface ParsedConfig {
  text: string;
  top: AST.TOMLTopLevelTable;
  value: TomlTable;
}

/** Plain objects all the way down, so two parses compare by content alone. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: TomlTable = {};
    for (const [key, v] of Object.entries(value)) out[key] = plain(v);
    return out;
  }
  return value;
}

function parse(text: string, file: string): ParsedConfig {
  let program: AST.TOMLProgram;
  try {
    program = parseTOML(text, { tomlVersion: 'latest' });
  } catch (err) {
    throw new CodexConfigError(`${file} is not valid TOML (${err instanceof Error ? err.message : err}). Fix it, then try again.`);
  }
  return { text, top: program.body[0], value: plain(getStaticTOMLValue(program)) as TomlTable };
}

function read(codexHome: string): ParsedConfig {
  const file = configPath(codexHome);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') text = '';
    else throw err;
  }
  return parse(text, file);
}

function keyPath(key: AST.TOMLKey): string[] {
  return key.keys.map((k) => (k.type === 'TOMLBare' ? k.name : k.value));
}

const samePath = (a: readonly (string | number)[], b: readonly string[]): boolean => a.length === b.length && a.every((part, i) => part === b[i]);

/** The top-level `model_provider = …` entry. */
function providerEntry(top: AST.TOMLTopLevelTable): AST.TOMLKeyValue | undefined {
  return top.body.find((node): node is AST.TOMLKeyValue => node.type === 'TOMLKeyValue' && samePath(keyPath(node.key), ['model_provider']));
}

/** The `[model_providers.runhq]` table. */
function providerSection(top: AST.TOMLTopLevelTable): AST.TOMLTable | undefined {
  return top.body.find((node): node is AST.TOMLTable => node.type === 'TOMLTable' && node.kind === 'standard' && samePath(node.resolvedKey, ['model_providers', CODEX_GATEWAY_PROVIDER]));
}

function providersOf(value: TomlTable): TomlTable | undefined {
  const providers = value.model_providers;
  return providers && typeof providers === 'object' && !Array.isArray(providers) ? (providers as TomlTable) : undefined;
}

/** The whole lines `[start, end)` sits on: a node's own trailing comment and line break go with it. */
function lineSpan(text: string, start: number, end: number): [number, number] {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  return [from, newline === -1 ? text.length : newline + 1];
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Edits never overlap; at one place they go in the order given. What they put
 * in is written with `\n` and goes in with the file's own line ending, so a
 * CRLF file (written on Windows) stays CRLF throughout.
 */
function applyEdits(text: string, edits: Edit[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const ordered = edits.map((edit, i) => ({ edit, i })).sort((a, b) => a.edit.start - b.edit.start || a.i - b.i);
  let out = '';
  let at = 0;
  for (const { edit } of ordered) {
    out += text.slice(at, edit.start) + (eol === '\n' ? edit.text : edit.text.replace(/\n/g, eol));
    at = edit.end;
  }
  return out + text.slice(at);
}

/** Parse what an edit made, and refuse it unless it says exactly `expected`. */
function verified(next: string, expected: TomlTable, file: string): string {
  const after = parse(next, file).value;
  if (!isDeepStrictEqual(withoutEmptyProviders(after), withoutEmptyProviders(expected))) {
    throw new CodexConfigError(`${file} defines \`model_providers.${CODEX_GATEWAY_PROVIDER}\` or \`model_provider\` in a way RunHQ cannot edit without changing anything else. Remove them, then try again.`);
  }
  return next;
}

/** `model_providers` with nothing left in it is the same configuration as none. */
function withoutEmptyProviders(value: TomlTable): TomlTable {
  const providers = providersOf(value);
  if (!providers || Object.keys(providers).length > 0) return value;
  const { model_providers: _empty, ...rest } = value;
  return rest;
}

function save(codexHome: string, text: string): void {
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  // It holds the gateway token now: the owner's alone, as auth.json is.
  writeFileAtomic(configPath(codexHome), text, 0o600);
}

export interface CodexGatewayWrite {
  /** The file changed. */
  changed: boolean;
  /**
   * What `model_provider` said before the pool's went in, for {@link clearCodexGateway}
   * to put back: the person's own provider, or null for none. Undefined when it
   * already named the pool's, so there was nothing of theirs to keep this time.
   */
  replaced: string | null | undefined;
}

/**
 * Run Codex on the gateway. Rewrites the file only when that changes what it
 * says. Throws {@link CodexConfigError}, writing nothing, when the file cannot
 * be edited, and when it has a `runhq` provider this did not write.
 */
export function writeCodexGateway(codexHome: string, gateway: CodexGateway): CodexGatewayWrite {
  const file = configPath(codexHome);
  const config = read(codexHome);
  const wanted = providerTable(gateway);
  const current = config.value.model_provider;
  if (current !== undefined && typeof current !== 'string') throw new CodexConfigError(`${file}: \`model_provider\` is not a string. Fix it, then try again.`);
  const existing = providersOf(config.value)?.[CODEX_GATEWAY_PROVIDER];
  if (existing !== undefined && !isOurs(existing, gateway)) {
    throw new CodexConfigError(`${file} already has a \`model_providers.${CODEX_GATEWAY_PROVIDER}\` of its own, which RunHQ will not replace. Rename or remove it, then try again.`);
  }
  const replaced = current === CODEX_GATEWAY_PROVIDER ? undefined : current ?? null;
  if (replaced === undefined && isDeepStrictEqual(existing, wanted)) return { changed: false, replaced };

  const { text, top } = config;
  const edits: Edit[] = [];
  const entry = providerEntry(top);
  // The file as it ends once the key is in: the table goes after it, a blank line between.
  let endsWithBreak = text.endsWith('\n');
  let empty = text.length === 0;
  if (entry) {
    edits.push({ start: entry.range[0], end: entry.range[1], text: PROVIDER_LINE });
  } else {
    // A top-level key goes before the first table: after the last top-level key there is, else first in the file.
    const lastKey = top.body.filter((node) => node.type === 'TOMLKeyValue').at(-1);
    const at = lastKey ? lineSpan(text, lastKey.range[0], lastKey.range[1])[1] : 0;
    const breakFirst = at > 0 && text[at - 1] !== '\n';
    edits.push({ start: at, end: at, text: `${breakFirst ? '\n' : ''}${PROVIDER_LINE}\n` });
    if (at === text.length) {
      endsWithBreak = true;
      empty = false;
    }
  }
  const section = providerSection(top);
  if (section) {
    const [start, end] = lineSpan(text, section.range[0], section.range[1]);
    edits.push({ start, end, text: renderProvider(gateway) });
  } else {
    const gap = empty ? '' : endsWithBreak ? '\n' : '\n\n';
    edits.push({ start: text.length, end: text.length, text: `${gap}${renderProvider(gateway)}` });
  }

  const expected: TomlTable = { ...config.value, model_provider: CODEX_GATEWAY_PROVIDER, model_providers: { ...providersOf(config.value), [CODEX_GATEWAY_PROVIDER]: wanted } };
  save(codexHome, verified(applyEdits(text, edits), expected, file));
  return { changed: true, replaced };
}

/**
 * Take the gateway back out: the `runhq` provider when it is this gateway's
 * with this token, and `model_provider = "runhq"` with it — back to `restore`,
 * the person's own provider it replaced ({@link CodexGatewayWrite.replaced}),
 * or gone when they had none. A provider someone else set is left where it is.
 * Returns whether the file changed.
 */
export function clearCodexGateway(codexHome: string, gateway: CodexGateway, restore: string | null = null): boolean {
  const file = configPath(codexHome);
  if (!fs.existsSync(file)) return false;
  const config = read(codexHome);
  const ours = providersOf(config.value)?.[CODEX_GATEWAY_PROVIDER] as TomlTable | undefined;
  const section = providerSection(config.top);
  if (!section || !ours || ours.base_url !== gateway.baseUrl || ours.experimental_bearer_token !== gateway.token) return false;

  const { text, top } = config;
  const [from, end] = lineSpan(text, section.range[0], section.range[1]);
  // The blank line it was put in after goes with it.
  const previousLine = from >= 2 ? text.lastIndexOf('\n', from - 2) + 1 : 0;
  const start = from > 0 && text.slice(previousLine, from).trim() === '' ? previousLine : from;
  const edits: Edit[] = [{ start, end, text: '' }];
  const { [CODEX_GATEWAY_PROVIDER]: _ours, ...otherProviders } = providersOf(config.value)!;
  const expected: TomlTable = { ...config.value, model_providers: otherProviders };
  const entry = providerEntry(top);
  if (entry && config.value.model_provider === CODEX_GATEWAY_PROVIDER) {
    if (restore !== null) {
      edits.push({ start: entry.range[0], end: entry.range[1], text: `model_provider = ${tomlString(restore)}` });
      expected.model_provider = restore;
    } else {
      const [lineStart, lineEnd] = lineSpan(text, entry.range[0], entry.range[1]);
      edits.push({ start: lineStart, end: lineEnd, text: '' });
      delete expected.model_provider;
    }
  }
  save(codexHome, verified(applyEdits(text, edits), expected, file));
  return true;
}

/** The gateway Codex at `codexHome` runs on, or null. Unreadable config: none it could be running on either. */
export function readCodexGateway(codexHome: string): CodexGateway | null {
  let value: TomlTable;
  try {
    value = read(codexHome).value;
  } catch {
    return null;
  }
  if (value.model_provider !== CODEX_GATEWAY_PROVIDER) return null;
  const provider = providersOf(value)?.[CODEX_GATEWAY_PROVIDER] as TomlTable | undefined;
  const baseUrl = provider?.base_url;
  const token = provider?.experimental_bearer_token;
  return typeof baseUrl === 'string' && typeof token === 'string' ? { baseUrl, token } : null;
}

/**
 * Does Codex at `codexHome` run on its ChatGPT sign-in (`auth.json`)? Only
 * while its model provider is OpenAI's own (`model_provider` unset or
 * `"openai"`) or one marked `requires_openai_auth = true`. On any other
 * provider (the RunHQ pool's included) Codex reports no sign-in at all
 * (`getAuthStatus` → `authMethod: null`), whatever `auth.json` holds.
 * Measured on codex-cli 0.174.0: `app-server` reads the top-level
 * `model_provider` only, and a profile's does not change its answer.
 * Unreadable config: Codex cannot start on it, so no.
 */
export function codexUsesChatgptSignIn(codexHome: string): boolean {
  let value: TomlTable;
  try {
    value = read(codexHome).value;
  } catch {
    return false;
  }
  const provider = value.model_provider;
  if (provider === undefined || provider === 'openai') return true;
  if (typeof provider !== 'string') return false;
  const table = providersOf(value)?.[provider];
  return !!table && typeof table === 'object' && (table as TomlTable).requires_openai_auth === true;
}

/**
 * The same provider for a run that loads no config.toml: `-c` overrides
 * naming it, and the token in `env` (read by Codex through `env_key`), never
 * on argv.
 */
export function codexGatewayOverrides(gateway: CodexGateway): { args: string[]; env: Record<string, string> } {
  const key = `model_providers.${CODEX_GATEWAY_PROVIDER}`;
  return {
    args: [
      '-c', `model_provider=${tomlString(CODEX_GATEWAY_PROVIDER)}`,
      '-c', `${key}.name=${tomlString(PROVIDER_NAME)}`,
      '-c', `${key}.base_url=${tomlString(gateway.baseUrl)}`,
      '-c', `${key}.env_key=${tomlString(CODEX_GATEWAY_TOKEN_ENV)}`,
      '-c', `${key}.wire_api=${tomlString('responses')}`,
    ],
    env: { [CODEX_GATEWAY_TOKEN_ENV]: gateway.token },
  };
}
