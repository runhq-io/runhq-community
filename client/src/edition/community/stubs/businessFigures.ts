/**
 * Community edition stand-in for `@/components/dashboard/businessFigures` (client/build-config/edition.ts).
 * The business figures — revenue, MRR, users, traffic, open requests — are the
 * paid modules' (Revenue, Sales & Support, Marketing), read from RunHQ cloud's
 * server dashboard. Community has neither, so there is no figure to word.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { DashboardMoney } from '@/api/homeDashboardApi';
import type { ServerDashboard } from '@/api/serverDashboardApi';
import type { BusinessFigure, BusinessInput } from '@/components/dashboard/businessFigureTypes';

export type { BusinessTab, BusinessTarget, BusinessFigure, BusinessInput } from '@/components/dashboard/businessFigureTypes';

export function moneyDelta(_current: DashboardMoney[], _previous: DashboardMoney[]): number | null {
  return null;
}

export function describeBusiness(_input: BusinessInput): BusinessFigure[] {
  return [];
}

export function describeServerBusiness(_dashboard: ServerDashboard | null): BusinessFigure[] {
  return [];
}
