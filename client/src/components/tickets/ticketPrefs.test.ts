// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { DEFAULT_TICKET_PREFS, loadTicketPrefs, saveTicketPrefs } from './ticketPrefs';

beforeEach(() => localStorage.clear());

describe('ticketPrefs', () => {
  it('starts on Open, grouped by stage, newest first, nothing narrowed', () => {
    expect(loadTicketPrefs('u1', 'p1')).toEqual(DEFAULT_TICKET_PREFS);
  });

  it('keeps each person\'s choices per project', () => {
    const mine = { ...DEFAULT_TICKET_PREFS, view: 'closed' as const, groupBy: 'creator' as const, creator: 'member:u1', category: 'feature' as const, collapsed: { closed: ['stage:cancelled'] } };
    saveTicketPrefs('u1', 'p1', mine);
    expect(loadTicketPrefs('u1', 'p1')).toEqual(mine);
    expect(loadTicketPrefs('u1', 'p2')).toEqual(DEFAULT_TICKET_PREFS);
    expect(loadTicketPrefs('u2', 'p1')).toEqual(DEFAULT_TICKET_PREFS);
  });

  it('drops values it does not know rather than trusting them', () => {
    localStorage.setItem('runhq:tickets:u1:p1', JSON.stringify({ view: 'kanban', groupBy: 'mood', sort: 'random', agent: 'maybe', category: 'urgent', collapsed: { bogus: ['x'], open: [1, 'stage:waiting'] } }));
    expect(loadTicketPrefs('u1', 'p1')).toEqual({ ...DEFAULT_TICKET_PREFS, collapsed: { open: ['stage:waiting'] } });
  });

  it('survives a corrupt entry', () => {
    localStorage.setItem('runhq:tickets:u1:p1', '{not json');
    expect(loadTicketPrefs('u1', 'p1')).toEqual(DEFAULT_TICKET_PREFS);
  });
});
