import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexConfigError, clearCodexGateway, codexGatewayOverrides, codexUsesChatgptSignIn, readCodexGateway, writeCodexGateway } from './codexGateway.js';

const GATEWAY = { baseUrl: 'https://api.test/api/inference/openai/v1', token: 'rhq_inf_1' };
const PROVIDER = `[model_providers.runhq]
name = "RunHQ pool"
base_url = "https://api.test/api/inference/openai/v1"
experimental_bearer_token = "rhq_inf_1"
wire_api = "responses"
`;

let home: string;
let file: string;
const read = () => fs.readFileSync(file, 'utf8');
const write = (text: string) => fs.writeFileSync(file, text);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gateway-'));
  file = path.join(home, 'config.toml');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("Codex's config.toml", () => {
  // What Codex itself writes there, with a person's comments in it.
  const theirs = `# my codex setup
model = "gpt-5.5" # the big one
model_reasoning_effort = "high"

[projects."/home/user/projects/app"]
trust_level = "trusted"

# Linear, for tickets
[mcp_servers.linear]
command = "npx"
args = ["-y", "mcp-remote", "https://mcp.linear.app/sse"]
`;

  it('gains the provider, and every byte that was there stays', () => {
    write(theirs);
    expect(writeCodexGateway(home, GATEWAY)).toEqual({ changed: true, replaced: null });
    expect(read()).toBe(`# my codex setup
model = "gpt-5.5" # the big one
model_reasoning_effort = "high"
model_provider = "runhq"

[projects."/home/user/projects/app"]
trust_level = "trusted"

# Linear, for tickets
[mcp_servers.linear]
command = "npx"
args = ["-y", "mcp-remote", "https://mcp.linear.app/sse"]

${PROVIDER}`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps a CRLF file CRLF, in and out again', () => {
    const crlf = theirs.replace(/\n/g, '\r\n');
    write(crlf);
    writeCodexGateway(home, GATEWAY);
    expect(read().replace(/\r\n/g, '')).not.toContain('\n');
    expect(readCodexGateway(home)).toEqual(GATEWAY);
    expect(clearCodexGateway(home, GATEWAY)).toBe(true);
    expect(read()).toBe(crlf);
  });

  it('loses exactly what it gained', () => {
    write(theirs);
    writeCodexGateway(home, GATEWAY);
    expect(clearCodexGateway(home, GATEWAY)).toBe(true);
    expect(read()).toBe(theirs);
  });

  it('is created when Codex has none, and emptied again', () => {
    writeCodexGateway(home, GATEWAY);
    expect(read()).toBe(`model_provider = "runhq"\n\n${PROVIDER}`);
    clearCodexGateway(home, GATEWAY);
    expect(read()).toBe('');
  });

  it('is not rewritten when it already says so', () => {
    writeCodexGateway(home, GATEWAY);
    const before = fs.statSync(file).ino;
    expect(writeCodexGateway(home, GATEWAY)).toEqual({ changed: false, replaced: undefined });
    expect(fs.statSync(file).ino).toBe(before);
  });

  it('a new token replaces the old in place', () => {
    write(theirs);
    writeCodexGateway(home, GATEWAY);
    writeCodexGateway(home, { ...GATEWAY, token: 'rhq_inf_2' });
    expect(read().match(/experimental_bearer_token/g)).toHaveLength(1);
    expect(readCodexGateway(home)).toEqual({ ...GATEWAY, token: 'rhq_inf_2' });
    // The old token's provider is not there to take out; the new one is.
    expect(clearCodexGateway(home, GATEWAY)).toBe(false);
    expect(clearCodexGateway(home, { ...GATEWAY, token: 'rhq_inf_2' })).toBe(true);
    expect(read()).toBe(theirs);
  });

  it('a provider of their own is handed back when the pool\'s goes in, and put back when it comes out', () => {
    const own = 'model_provider = "ollama" # local\n\n[model_providers.ollama]\nname = "Ollama"\nbase_url = "http://localhost:11434/v1"\n';
    write(own);
    expect(writeCodexGateway(home, GATEWAY)).toEqual({ changed: true, replaced: 'ollama' });
    expect(readCodexGateway(home)).toEqual(GATEWAY);
    expect(read()).toContain('[model_providers.ollama]');
    // A renewal on top learns nothing new of theirs.
    expect(writeCodexGateway(home, { ...GATEWAY, token: 'rhq_inf_2' }).replaced).toBeUndefined();
    expect(clearCodexGateway(home, { ...GATEWAY, token: 'rhq_inf_2' }, 'ollama')).toBe(true);
    expect(read()).toBe(own);
  });

  it('never replaces a `runhq` provider it did not write: refused, nothing written, and never taken out', () => {
    const own = 'model_provider = "runhq"\n\n[model_providers.runhq]\nname = "My relay"\nbase_url = "http://localhost:9999/v1"\nenv_key = "MY_KEY"\n';
    write(own);
    expect(() => writeCodexGateway(home, GATEWAY)).toThrow(/of its own/);
    expect(read()).toBe(own);
    expect(clearCodexGateway(home, GATEWAY)).toBe(false);
    expect(read()).toBe(own);
  });

  it('a value someone else set is left', () => {
    writeCodexGateway(home, GATEWAY);
    // Someone pointed the provider elsewhere: not ours to take out.
    write(read().replace('rhq_inf_1', 'their_token'));
    expect(clearCodexGateway(home, GATEWAY)).toBe(false);
    expect(read()).toContain('their_token');
  });

  it('keeps a provider table that sits between others in its place', () => {
    write(`model = "o3"\n\n${PROVIDER.replace('rhq_inf_1', 'old')}\n[mcp_servers.x]\ncommand = "x"\n`);
    writeCodexGateway(home, GATEWAY);
    expect(read()).toBe(`model = "o3"\nmodel_provider = "runhq"\n\n${PROVIDER}\n[mcp_servers.x]\ncommand = "x"\n`);
    clearCodexGateway(home, GATEWAY);
    expect(read()).toBe('model = "o3"\n\n[mcp_servers.x]\ncommand = "x"\n');
  });

  it('a file with no line break at its end still gets the key on its own line', () => {
    write('model = "o3"');
    writeCodexGateway(home, GATEWAY);
    expect(read()).toBe(`model = "o3"\nmodel_provider = "runhq"\n\n${PROVIDER}`);
  });

  it('refuses to touch a file that is not TOML', () => {
    write('model = "o3\n[oops');
    expect(() => writeCodexGateway(home, GATEWAY)).toThrow(CodexConfigError);
    expect(read()).toBe('model = "o3\n[oops');
    expect(readCodexGateway(home)).toBeNull();
  });

  it('refuses an edit that would change anything else, and writes nothing', () => {
    // `runhq` defined inline: a [model_providers.runhq] table next to it would redefine it.
    const inline = 'model_providers.runhq = { name = "mine", base_url = "http://x" }\n';
    write(inline);
    expect(() => writeCodexGateway(home, GATEWAY)).toThrow(CodexConfigError);
    expect(read()).toBe(inline);
  });

  it('is read back only while Codex is on it', () => {
    expect(readCodexGateway(home)).toBeNull();
    write(theirs);
    expect(readCodexGateway(home)).toBeNull();
    writeCodexGateway(home, GATEWAY);
    expect(readCodexGateway(home)).toEqual(GATEWAY);
  });
});

describe('a run that loads no config.toml', () => {
  it('names the provider in overrides, its token in the environment and never on argv', () => {
    const { args, env } = codexGatewayOverrides(GATEWAY);
    expect(args).toEqual([
      '-c', 'model_provider="runhq"',
      '-c', 'model_providers.runhq.name="RunHQ pool"',
      '-c', 'model_providers.runhq.base_url="https://api.test/api/inference/openai/v1"',
      '-c', 'model_providers.runhq.env_key="RUNHQ_CODEX_GATEWAY_TOKEN"',
      '-c', 'model_providers.runhq.wire_api="responses"',
    ]);
    expect(args.join(' ')).not.toContain('rhq_inf_1');
    expect(env).toEqual({ RUNHQ_CODEX_GATEWAY_TOKEN: 'rhq_inf_1' });
  });
});

describe('codexUsesChatgptSignIn', () => {
  it('is yes with no config, and with OpenAI as the provider', () => {
    expect(codexUsesChatgptSignIn(home)).toBe(true);
    write('model = "gpt-6.1-sol"\n');
    expect(codexUsesChatgptSignIn(home)).toBe(true);
    write('model_provider = "openai"\n');
    expect(codexUsesChatgptSignIn(home)).toBe(true);
  });

  it('is no on the RunHQ pool, whatever auth.json holds', () => {
    writeCodexGateway(home, GATEWAY);
    expect(codexUsesChatgptSignIn(home)).toBe(false);
    clearCodexGateway(home, GATEWAY);
    expect(codexUsesChatgptSignIn(home)).toBe(true);
  });

  it('is yes on a provider of the person\'s marked requires_openai_auth, no on one that is not', () => {
    write('model_provider = "mine"\n[model_providers.mine]\nname = "x"\nbase_url = "http://x/v1"\nrequires_openai_auth = true\n');
    expect(codexUsesChatgptSignIn(home)).toBe(true);
    write('model_provider = "mine"\n[model_providers.mine]\nname = "x"\nbase_url = "http://x/v1"\n');
    expect(codexUsesChatgptSignIn(home)).toBe(false);
    write('model_provider = "ollama"\n');
    expect(codexUsesChatgptSignIn(home)).toBe(false);
  });

  it('reads the top-level provider only, as codex app-server does', () => {
    write('profile = "p"\n[profiles.p]\nmodel_provider = "mine"\n[model_providers.mine]\nname = "x"\nbase_url = "http://x/v1"\n');
    expect(codexUsesChatgptSignIn(home)).toBe(true);
  });

  it('is no on a config Codex cannot start on', () => {
    write('model_provider = \n');
    expect(codexUsesChatgptSignIn(home)).toBe(false);
  });
});
