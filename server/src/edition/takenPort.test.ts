import { describe, expect, it, afterEach } from 'vitest';
import net from 'node:net';
import { listenWithTakenPortPolicy, type TakenPort, type TakenPortPolicy } from './takenPort.js';
import { REFUSE_TAKEN_PORT } from './community/takenPort.js';

const servers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => (s.listening ? s.close(() => resolve()) : resolve()))));
});

function track(server: net.Server): net.Server {
  servers.push(server);
  return server;
}

/** A listener on a free loopback port: the program already holding it. */
async function holder(): Promise<{ server: net.Server; port: number }> {
  const server = track(net.createServer((socket) => socket.end('holder\n')));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as net.AddressInfo).port };
}

async function holderAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('data', (data) => {
      socket.destroy();
      resolve(data.toString() === 'holder\n');
    });
    socket.once('error', () => resolve(false));
  });
}

describe('listenWithTakenPortPolicy', () => {
  it('Community refuses a taken port, naming it and PORT=, and leaves its holder running', async () => {
    const { port } = await holder();
    const server = track(net.createServer());

    const refused = await listenWithTakenPortPolicy(server, port, '127.0.0.1', REFUSE_TAKEN_PORT).catch((err: Error) => err);

    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain(`Port ${port} on 127.0.0.1 is already in use`);
    expect((refused as Error).message).toContain('PORT=');
    expect((refused as Error).message).toContain("won't stop it");
    expect(server.listening).toBe(false);
    expect(await holderAnswers(port)).toBe(true);
  });

  it('asks the policy on every refused listen and listens once it frees the port', async () => {
    const held = await holder();
    const asked: TakenPort[] = [];
    const freeing: TakenPortPolicy = {
      onTaken: (taken) => {
        asked.push(taken);
        if (taken.attempt === 1) return { retryAfterMs: 0 };
        held.server.close();
        return { retryAfterMs: 50 };
      },
    };
    const server = track(net.createServer());

    await listenWithTakenPortPolicy(server, held.port, '127.0.0.1', freeing);

    expect(server.listening).toBe(true);
    expect((server.address() as net.AddressInfo).port).toBe(held.port);
    expect(asked.map((t) => t.attempt)).toEqual([1, 2]);
    expect(asked.every((t) => t.port === held.port && t.host === '127.0.0.1' && t.error.code === 'EADDRINUSE')).toBe(true);
  });

  it('fails with the policy’s error when it gives up', async () => {
    const { port } = await holder();
    const server = track(net.createServer());
    const policy: TakenPortPolicy = { onTaken: ({ attempt, error }) => (attempt > 2 ? { error } : { retryAfterMs: 0 }) };

    const err = await listenWithTakenPortPolicy(server, port, '127.0.0.1', policy).catch((e: NodeJS.ErrnoException) => e);

    expect((err as NodeJS.ErrnoException).code).toBe('EADDRINUSE');
    expect(await holderAnswers(port)).toBe(true);
  });

  it('never consults the policy for other listen errors', async () => {
    const server = track(net.createServer());
    let asked = false;
    const err = await listenWithTakenPortPolicy(server, 1, '192.0.2.1', { onTaken: () => ((asked = true), { retryAfterMs: 0 }) })
      .catch((e: NodeJS.ErrnoException) => e);
    expect((err as NodeJS.ErrnoException).code).not.toBe('EADDRINUSE');
    expect(asked).toBe(false);
  });
});
