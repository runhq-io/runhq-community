import { expect } from 'vitest';

/**
 * The third argument of every composer `claudeCode.send`: the message's own
 * name, a v4 UUID the server delivers once and answers repeats of with the
 * first delivery's outcome (74b083f76 — a send whose answer was lost is asked
 * about again under the same name, never sent twice).
 */
export const NAMED_SEND = {
  messageId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
};
