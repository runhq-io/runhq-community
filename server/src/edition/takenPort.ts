/**
 * What the server does when the port it was told to listen on is taken
 * (`EADDRINUSE`): an edition decision (ServerEdition.takenPort).
 *
 *   cloud      the machine runs nothing but this server, so whatever holds the
 *              port is a stale copy of it: stop it and listen again
 *              (ee/reclaimTakenPort.ts).
 *   Community  the server runs on someone's own computer, where the port may be
 *              anything of theirs: never touch it; refuse to start and say how
 *              to pick another port (community/takenPort.ts).
 */
import type { Server } from 'node:net';

export interface TakenPort {
  readonly port: number;
  readonly host: string;
  /** 1 for the first refused listen, 2 for the retry after it, … */
  readonly attempt: number;
  /** The listen's own error. */
  readonly error: NodeJS.ErrnoException;
}

/** Listen again after `retryAfterMs` (the edition freed the port), or fail the boot with `error`. */
export type TakenPortAnswer = { readonly retryAfterMs: number } | { readonly error: Error };

export interface TakenPortPolicy {
  onTaken(taken: TakenPort): TakenPortAnswer;
}

/**
 * Listen on `port`/`host`; when the port is taken, do what `policy` answers.
 * Port 0 (the OS picks one) is never taken. Any other listen error fails at once.
 */
export function listenWithTakenPortPolicy(server: Server, port: number, host: string, policy: TakenPortPolicy): Promise<void> {
  const attemptListen = (attempt: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeListener('listening', onListening);
        if (err.code !== 'EADDRINUSE' || port === 0) {
          reject(err);
          return;
        }
        const answer = policy.onTaken({ port, host, attempt, error: err });
        if ('error' in answer) {
          reject(answer.error);
          return;
        }
        setTimeout(() => attemptListen(attempt + 1).then(resolve, reject), answer.retryAfterMs);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  return attemptListen(1);
}
