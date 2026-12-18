/**
 * netBridge — the egress path of a bubblewrap run with a private network
 * namespace (`--unshare-net`).
 *
 * Inside such a namespace there is only a loopback interface, so the host's
 * egress proxy is unreachable over TCP. SandboxSpawnService binds the proxy's
 * unix socket into the sandbox and starts the command under this bridge,
 * which:
 *   1. listens on 127.0.0.1:<free port> INSIDE the namespace and pipes every
 *      connection to the proxy's unix socket;
 *   2. points the standard proxy variables (HTTPS_PROXY, HTTP_PROXY, their
 *      lowercase forms, NODE_USE_ENV_PROXY) at that port, with the run's
 *      proxy credential;
 *   3. serves each `--forward <port>` at 127.0.0.1:<port> INSIDE the
 *      namespace, tunnelling every connection to the HOST's 127.0.0.1:<port>
 *      through the proxy (a CONNECT with the run's credential, so the proxy's
 *      allowlist still decides): a project's model gateway on this machine
 *      (a local Ollama) answers at the address its coder was given;
 *   4. runs the command as its child with the terminal/stdio inherited,
 *      forwards termination signals to it, and exits with its status.
 *
 * A process that ignores the proxy variables simply has no route out: the
 * namespace has no other interface.
 *
 * STANDALONE: this file is bound into sandboxes by itself and run by the
 * sandbox's `node`, so it imports nothing but node builtins (and is `.mts`
 * so it runs as ESM without a package.json beside it).
 *
 * Usage: node netBridge.mjs --socket <path> --user <u> --password <p> [--forward <port>]… -- <command> [args…]
 */
import { spawn } from 'node:child_process';
import * as net from 'node:net';

function parseArgs(argv: string[]): { socket: string; user: string; password: string; forwards: number[]; command: string; args: string[] } {
  const sep = argv.indexOf('--');
  if (sep < 0 || sep === argv.length - 1) throw new Error('usage: netBridge --socket <path> --user <u> --password <p> -- <command> [args…]');
  const opts = argv.slice(0, sep);
  const get = (name: string): string => {
    const i = opts.indexOf(`--${name}`);
    if (i < 0 || i + 1 >= opts.length) throw new Error(`netBridge: missing --${name}`);
    return opts[i + 1];
  };
  const forwards: number[] = [];
  opts.forEach((opt, i) => {
    if (opt !== '--forward') return;
    const port = Number(opts[i + 1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`netBridge: bad --forward ${opts[i + 1]}`);
    forwards.push(port);
  });
  return { socket: get('socket'), user: get('user'), password: get('password'), forwards, command: argv[sep + 1], args: argv.slice(sep + 2) };
}

/**
 * A connection to the host's 127.0.0.1:<port>, through the proxy: CONNECT with
 * the run's credential, then the bytes both ways. Refused (or not answered
 * 200) by the proxy: the client's connection is closed.
 */
function tunnel(client: net.Socket, socket: string, auth: string, port: number): void {
  const upstream = net.connect(socket);
  client.pause();
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
  upstream.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
  let head = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) {
      if (head.length > 8192) { upstream.destroy(); client.destroy(); }
      return;
    }
    upstream.off('data', onData);
    if (!/^HTTP\/1\.[01] 200/.test(head.subarray(0, end).toString('latin1'))) {
      upstream.destroy();
      client.destroy();
      return;
    }
    const rest = head.subarray(end + 4);
    if (rest.length > 0) client.write(rest);
    upstream.pipe(client);
    client.pipe(upstream);
    client.resume();
  };
  upstream.on('data', onData);
}

/** Listen on 127.0.0.1:<port> inside the namespace for each forward; resolves once all are listening. */
function serveForwards(opts: { socket: string; user: string; password: string; forwards: number[] }): Promise<void> {
  const auth = Buffer.from(`${opts.user}:${opts.password}`).toString('base64');
  return Promise.all(opts.forwards.map((port) => new Promise<void>((resolve, reject) => {
    const server = net.createServer((client) => tunnel(client, opts.socket, auth, port));
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  }))).then(() => undefined);
}

const FORWARDED: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'];

function main(): void {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }

  const server = net.createServer((client) => {
    const upstream = net.connect(opts.socket);
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  server.on('error', (err) => {
    process.stderr.write(`netBridge: ${err.message}\n`);
    process.exit(2);
  });

  server.listen(0, '127.0.0.1', () => serveForwards(opts).then(() => {
    const { port } = server.address() as net.AddressInfo;
    const url = `http://${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}@127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HTTPS_PROXY: url,
      HTTP_PROXY: url,
      https_proxy: url,
      http_proxy: url,
      // Node's own fetch/http honour the variables only when asked (Node 24+).
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    };
    const child = spawn(opts.command, opts.args, { stdio: 'inherit', env });
    const forward = (signal: NodeJS.Signals) => () => {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };
    for (const signal of FORWARDED) process.on(signal, forward(signal));
    child.on('error', (err) => {
      process.stderr.write(`netBridge: cannot run ${opts.command}: ${err.message}\n`);
      process.exit(127);
    });
    child.on('exit', (code, signal) => {
      server.close();
      if (signal) {
        for (const s of FORWARDED) process.removeAllListeners(s);
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 1);
    });
  }, (err: Error) => {
    process.stderr.write(`netBridge: cannot forward a port: ${err.message}\n`);
    process.exit(2);
  }));
}

main();
