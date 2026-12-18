/**
 * What the cloud BE answers about money: a usage breakdown over any range
 * (`billing/usageBreakdown.ts`, customer view) and the account's monthly
 * statements against its balance ledger (`billing/statements.ts`).
 *
 * Usage: everything billed over a range — machine hosting, disk storage and
 * metered calls — by component, time bucket, server, job, agent, feature and
 * model. `GET /api/billing/usage` covers every server the user owns;
 * `GET /api/servers/:id/usage` covers that server. Both take
 * `?from=YYYY-MM-DD&to=YYYY-MM-DD&tz=<IANA zone>` (inclusive days in that
 * zone; default: the current month).
 */

/** What a charge pays for — mirrors the cloud BE's rate card (`billing/rateCard.ts`). */
export type UsageComponent = 'hosting' | 'storage' | 'llm' | 'runhq_ai' | 'jev' | 'web_search' | 'voice' | 'dictation';

export type ComponentCents = Record<UsageComponent, number>;

export interface UsageComponentTotal {
  component: UsageComponent;
  costCents: number;
  /** Metered events (requests / searches / call lines). 0 for hosting and storage. */
  eventCount: number;
  /** Billed machine hours. 0 for every component but hosting. */
  hours: number;
  /** Provisioned disk billed, GB (summed over servers). 0 for every component but storage. */
  diskGb: number;
}

/** One row of a metered-call breakdown (by job, agent, feature or model). */
export interface UsageDimensionRow {
  /** The job/task id, agent id, feature id or model id; null = not attributed. */
  key: string | null;
  /** Human label when the ledger has one (task / agent label). */
  label: string | null;
  /** A representative server for the row, for deep links and the server column. */
  serverId: string | null;
  serverName: string | null;
  costCents: number;
  eventCount: number;
}

export interface UsageComponentBreakdown {
  /** The IANA zone the range and buckets are in. */
  timezone: string;
  /** Inclusive range, 'YYYY-MM-DD' in `timezone`. */
  from: string;
  to: string;
  /** Instants of the range's bounds (`to` is exclusive: the start of the day after). */
  periodStart: string;
  periodEnd: string;
  /** Chart buckets: days, or ISO weeks (bucket = its Monday) for long ranges. */
  bucket: 'day' | 'week';
  totalCostCents: number;
  /** The same-length range just before this one, for the trend. */
  previousTotalCostCents: number;
  /** Every component, zeros included. */
  byComponent: UsageComponentTotal[];
  /** Every bucket of the range up to today, idle buckets at 0. `day` = the bucket's first day. */
  days: Array<{ day: string; totalCostCents: number; byComponent: ComponentCents }>;
  /** Most expensive first. */
  servers: Array<{ serverId: string | null; serverName: string | null; totalCostCents: number; byComponent: ComponentCents }>;
  /** Metered calls (not hosting/storage), most expensive first, top 100 each. */
  byTask: UsageDimensionRow[];
  byAgent: UsageDimensionRow[];
  /** Calls RunHQ made on the workspace's behalf (ticket title, CRM suggest, …); key null = agents & jobs. */
  byFeature: UsageDimensionRow[];
  byModel: UsageDimensionRow[];
}

/**
 * Statements: the balance ledger summarised per calendar month (in the
 * caller's zone). `GET /api/billing/statements?tz=<IANA zone>`.
 */
export interface BillingPayment {
  id: string;
  /** ISO instant. */
  date: string;
  description: string | null;
  amountCents: number;
  currency: string;
  status: 'succeeded' | 'pending' | 'failed' | 'refunded';
  /** Stripe's hosted invoice / receipt, when Stripe gave one. */
  receiptUrl: string | null;
}

export interface BalanceStatement {
  /** 'YYYY-MM'. */
  month: string;
  /** Inclusive range, 'YYYY-MM-DD' (the current month ends today). */
  from: string;
  to: string;
  /** Balance when the month began; null before the ledger existed. */
  openingCents: number | null;
  /** Balance at the month's end (or now); null before the ledger existed. */
  closingCents: number | null;
  credits: {
    /** Plan allowance granted by paid invoices. */
    allowanceCents: number;
    /** Unused allowance that lapsed when a new period's allowance replaced it. */
    expiredCents: number;
    topUpCents: number;
    /** The free plan's one-time credit. */
    signupCents: number;
    /** Admin grants (+) and charges (−). */
    adjustmentCents: number;
  };
  /** Everything billed this month (hosting, storage, calls). */
  usageBilledCents: number;
  /** What of it came out of the balance. */
  usageDebitedCents: number;
  /** Billed while the balance was empty — not withdrawn. */
  uncollectedCents: number;
  /** Billed usage by component. */
  byComponent: ComponentCents;
  payments: BillingPayment[];
}

export interface BillingStatements {
  timezone: string;
  /** Newest first. */
  statements: BalanceStatement[];
  /** When the balance ledger began (earlier months have usage but no balance trail). */
  ledgerSince: string | null;
}
