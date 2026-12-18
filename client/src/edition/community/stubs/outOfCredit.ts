/**
 * Community edition stand-in for `@/lib/outOfCredit` (client/build-config/edition.ts).
 * Out of AI credit is RunHQ cloud's billing: a Community server has no RunHQ
 * credit, so no refusal is read as one and no sentence carries a billing link.
 * Exports what the shared screens use, with the original's types
 * (stubs.contract.test.ts holds them to it); none of its code is in a
 * Community bundle.
 */
export type OutOfCreditFix = 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill';

export function stripBillingLink(text: string): string {
  return text;
}

export function creditRefusalFromText(_text: string): { message: string; fix: OutOfCreditFix | null } | null {
  return null;
}
