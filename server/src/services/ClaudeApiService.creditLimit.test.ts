// server/src/services/ClaudeApiService.creditLimit.test.ts
//
// The cloud API answers /api/claude/tools with 402 + a `code` when the BILLED
// user (the workspace owner, under owner-pays) cannot fund the call. That is a
// standing condition, not a blip: it must surface as a typed CreditLimitError
// carrying the balance/plan the UI needs, and it must NOT be retried — 402 is
// absent from RETRYABLE_STATUS and burning the backoff window on it only delays
// the error the visitor is waiting on.
//
// Regression: with the owner's balance at 0¢, every widget-chat turn takes
// exactly this path, so it must end in a typed error, not a generic failure.
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { CreditLimitError } from '@runhq/server-runtime';
import { ClaudeApiService } from './ClaudeApiService.js';

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

/** Stand up a cloud-API stub that answers every call with `status` + `body`. */
async function stubApi(status: number, body: unknown): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, hits: () => hits };
}

function call(url: string): Promise<unknown> {
  return new ClaudeApiService(url, 'a-valid-looking-token').callWithTools(
    { system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 64 },
    {} as never,
  );
}

/** Await `call` expecting rejection, and hand back the thrown error typed. */
async function callAndCatch(url: string): Promise<Error & Partial<CreditLimitError>> {
  try {
    await call(url);
  } catch (e) {
    return e as Error & Partial<CreditLimitError>;
  }
  throw new Error('expected callWithTools to reject, but it resolved');
}

// The exact body the RunHQ cloud API returns for an exhausted balance.
const INSUFFICIENT = {
  error: 'Insufficient credits - please add more credits to continue',
  code: 'INSUFFICIENT_CREDITS',
  reason: 'insufficient_credits',
  balanceCents: 0,
  plan: 'free',
  hasPaymentMethod: false,
  periodEnd: '2026-03-31T23:59:59.999Z',
};

describe('ClaudeApiService — 402 credit limit', () => {
  it('turns a 402 into a typed CreditLimitError carrying the billing detail', async () => {
    const { url } = await stubApi(402, INSUFFICIENT);

    const err = await callAndCatch(url);

    expect(err).toBeInstanceOf(CreditLimitError);
    expect(err.code).toBe('INSUFFICIENT_CREDITS');
    expect(err.balanceCents).toBe(0);
    expect(err.plan).toBe('free');
    expect(err.hasPaymentMethod).toBe(false);
  });

  it("carries the API's fix and its sentence; drops a fix it does not know", async () => {
    const sentence = 'Out of AI credit: auto-refill could not charge your card — it was declined. Update your card. https://app.example.com/settings?section=billing';
    const { url } = await stubApi(402, { ...INSUFFICIENT, error: sentence, fix: 'update_card' });
    const err = await callAndCatch(url);
    expect(err.fix).toBe('update_card');
    expect(err.message).toBe(sentence);

    server?.close();
    const unknown = await stubApi(402, { ...INSUFFICIENT, fix: 'call_us' });
    expect((await callAndCatch(unknown.url)).fix).toBeNull();
  });

  it('does not retry a 402 — the balance will not reappear on a backoff timescale', async () => {
    const { url, hits } = await stubApi(402, INSUFFICIENT);

    await call(url).catch(() => undefined);

    expect(hits()).toBe(1);
  });

  it.each(['PAYMENT_PAST_DUE', 'NO_SUBSCRIPTION'] as const)(
    'maps the %s code to a CreditLimitError too', async (code) => {
      const { url } = await stubApi(402, { ...INSUFFICIENT, code });

      const err = await callAndCatch(url);

      expect(err).toBeInstanceOf(CreditLimitError);
      expect(err.code).toBe(code);
    },
  );

  it('leaves an unrecognised 402 code as a plain Error (no silent credit semantics)', async () => {
    const { url } = await stubApi(402, { ...INSUFFICIENT, code: 'SOMETHING_ELSE' });

    const err = await callAndCatch(url);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CreditLimitError);
  });
});
