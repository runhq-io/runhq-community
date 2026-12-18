import type { IncomingMessage } from 'node:http';

/** A request as Node presents it: raw header pairs, normalized headers, peer. */
export function req(opts: {
  peer: string | undefined;
  headers?: Array<[string, string]>;
  method?: string;
  url?: string;
}): IncomingMessage {
  const pairs = opts.headers ?? [];
  const headers: Record<string, string> = {};
  for (const [k, v] of pairs) {
    const key = k.toLowerCase();
    headers[key] = headers[key] === undefined ? v : `${headers[key]}, ${v}`;
  }
  return {
    rawHeaders: pairs.flat(),
    headers,
    method: opts.method ?? 'GET',
    url: opts.url ?? '/',
    socket: { remoteAddress: opts.peer },
  } as unknown as IncomingMessage;
}
