/**
 * Format a cents amount as a `$X.XX` string. Standard 2-decimal currency
 * display for any user-visible number — credit balance, plan price, top-ups,
 * etc. Sub-cent precision is preserved server-side (numeric(12,4)) for
 * accurate token-cost accounting, but rounded for the UI so users don't see
 * surprising 4-decimal outputs like `$0.0000`.
 */
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
