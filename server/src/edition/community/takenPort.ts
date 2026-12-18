/**
 * Community runs on someone's own computer: whatever holds the port is theirs
 * (another app, a dev server, a second RunHQ). It is never stopped; the server
 * refuses to start and says how to choose another port.
 */
import type { TakenPortPolicy } from '../takenPort.js';

export const REFUSE_TAKEN_PORT: TakenPortPolicy = Object.freeze<TakenPortPolicy>({
  onTaken: ({ port, host }) => ({
    error: new Error(
      `Port ${port} on ${host} is already in use by another program. RunHQ won't stop it. ` +
        `Start RunHQ on a free port instead, e.g. PORT=${port === 65535 ? port - 1 : port + 1}, or stop the program using port ${port}.`,
    ),
  }),
});
