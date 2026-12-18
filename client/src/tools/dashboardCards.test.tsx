/**
 * The dashboard-card contract.
 *
 * `TOOL_DASHBOARD_CARDS` is exhaustive over `ToolDashboardCardId` — a union
 * DERIVED from the catalog's declarations — so both halves of the pairing are
 * now a TYPECHECK rather than a test: a declared card with no component does
 * not compile, and a component for a card nobody declared cannot be written.
 * That is the whole reason the map moved from being keyed by tool (with
 * `null` standing in for "nothing to say") to being keyed by card.
 *
 * What is left to assert is what the typecheck cannot see: that the table the
 * app actually loads at runtime has a callable entry for exactly the declared
 * cards — a `Record` type is erased, so a merge that drops a line still
 * compiles at every call site and only fails when someone opens a dashboard.
 */
import { describe, it, expect } from 'vitest';
import { TOOL_DASHBOARD_CARD_ENTRIES, TOOLS, dashboardCardsFor } from '@runhq/ui';
import { TOOL_DASHBOARD_CARDS } from './dashboardCards';

describe('TOOL_DASHBOARD_CARDS', () => {
  it('has a callable component for exactly the cards the catalog declares', () => {
    const declared = TOOL_DASHBOARD_CARD_ENTRIES.map((entry) => entry.id).sort();
    expect(Object.keys(TOOL_DASHBOARD_CARDS).sort()).toEqual(declared);
    for (const id of declared) {
      expect(typeof TOOL_DASHBOARD_CARDS[id], `${id} has no component`).toBe('function');
    }
  });

  it('shows a tool nothing when that tool is not enabled', () => {
    const withoutTickets = dashboardCardsFor('project', ['jobs', 'deploy']).map((c) => c.id);
    expect(withoutTickets).not.toContain('todo:open');
    expect(withoutTickets).not.toContain('todo:review');
    expect(withoutTickets).toContain('jobs:active');
  });

  it('keeps the panels off a surface that has no room for them', () => {
    // A panel is three cells — half a page, but the WHOLE width of a project
    // card on the Server Dashboard. `wide` (two cells) is fine there: Traffic
    // carries a sparkline, which has a minimum readable width.
    for (const entry of dashboardCardsFor('server')) {
      expect(entry.spec.size, `${entry.id} is a panel on the server surface`).not.toBe('panel');
    }
  });

  it('declares every card under the tool that owns its figure', () => {
    for (const entry of TOOL_DASHBOARD_CARD_ENTRIES) {
      expect(entry.id).toBe(`${entry.tool}:${entry.spec.key}`);
      expect(TOOLS[entry.tool].dashboard).toContainEqual(entry.spec);
    }
  });
});
