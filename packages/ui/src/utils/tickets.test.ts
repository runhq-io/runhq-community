import { describe, expect, it } from 'vitest';
import type { Job, Todo } from '@runhq/server-protocol';
import {
  groupTickets, matchesTicketFilter, ticketAgent, ticketCreatorKey, ticketSource, ticketStage, ticketView,
  EMPTY_TICKET_FILTER, isTicketFilterEmpty, type LiveJobLookup,
} from './tickets';

type T = Pick<Todo,
  'id' | 'status' | 'isArchived' | 'gitBranch' | 'jobId' | 'channelId' | 'createdBy' | 'createdByType' | 'sourceType' | 'origin' | 'category'>;

const t = (over: Partial<T> = {}): T => ({
  id: over.id ?? 'x',
  status: 'pending',
  isArchived: false,
  gitBranch: null,
  jobId: null,
  channelId: 'ch1',
  createdBy: 'u1',
  createdByType: 'member',
  sourceType: 'native',
  origin: null,
  ...over,
});

const jobs = new Map<string, Pick<Job, 'status' | 'archivedAt'>>([
  ['j-work', { status: 'working', archivedAt: null }],
  ['j-help', { status: 'needs_help', archivedAt: null }],
  ['j-idle', { status: 'idle', archivedAt: null }],
  ['j-queued', { status: 'queued', archivedAt: null }],
  ['j-done', { status: 'completed', archivedAt: null }],
  ['j-arch', { status: 'idle', archivedAt: 123 }],
]);
const jobOf: LiveJobLookup = (id) => jobs.get(id);

describe('ticketView', () => {
  it('puts shipped and cancelled under Closed, archived under Archived, the rest Open', () => {
    expect(ticketView(t())).toBe('open');
    expect(ticketView(t({ status: 'merged' }))).toBe('open');
    expect(ticketView(t({ status: 'deployed:prod' }))).toBe('closed');
    expect(ticketView(t({ status: 'cancelled' }))).toBe('closed');
    expect(ticketView(t({ status: 'deployed:prod', isArchived: true }))).toBe('archived');
  });
});

describe('ticketAgent', () => {
  it('reads the live job, never the bare id', () => {
    expect(ticketAgent(t(), jobOf)).toBe('none');
    expect(ticketAgent(t({ jobId: 'j-work' }), jobOf)).toBe('working');
    expect(ticketAgent(t({ jobId: 'j-queued' }), jobOf)).toBe('working');
    expect(ticketAgent(t({ jobId: 'j-help' }), jobOf)).toBe('needs_you');
    expect(ticketAgent(t({ jobId: 'j-idle' }), jobOf)).toBe('idle');
    expect(ticketAgent(t({ jobId: 'j-done' }), jobOf)).toBe('none');
    expect(ticketAgent(t({ jobId: 'j-arch' }), jobOf)).toBe('none');
    expect(ticketAgent(t({ jobId: 'gone' }), jobOf)).toBe('none');
  });
});

describe('ticketStage', () => {
  it('walks the life of a ticket', () => {
    expect(ticketStage(t(), jobOf)).toEqual({ stage: 'waiting', envId: null });
    expect(ticketStage(t({ jobId: 'j-idle' }), jobOf).stage).toBe('working');
    expect(ticketStage(t({ status: 'in_progress', jobId: 'j-work' }), jobOf).stage).toBe('working');
    expect(ticketStage(t({ status: 'in_progress', jobId: 'j-done' }), jobOf).stage).toBe('stalled');
    expect(ticketStage(t({ status: 'done', gitBranch: 'ticket-1' }), jobOf).stage).toBe('review');
    expect(ticketStage(t({ status: 'reviewed', gitBranch: 'ticket-1' }), jobOf).stage).toBe('review');
    expect(ticketStage(t({ status: 'done' }), jobOf).stage).toBe('done');
    expect(ticketStage(t({ status: 'merged' }), jobOf).stage).toBe('merged');
    expect(ticketStage(t({ status: 'deployed:staging' }), jobOf)).toEqual({ stage: 'deployed', envId: 'staging' });
    expect(ticketStage(t({ status: 'deployed' }), jobOf)).toEqual({ stage: 'deployed', envId: null });
    expect(ticketStage(t({ status: 'cancelled' }), jobOf).stage).toBe('cancelled');
  });

  it('still says "review" for an archived ticket that got that far', () => {
    expect(ticketStage(t({ status: 'done', gitBranch: 'b', isArchived: true }), jobOf).stage).toBe('review');
  });
});

describe('ticketSource / ticketCreatorKey', () => {
  it('tells staff, public and automation apart', () => {
    expect(ticketSource(t())).toBe('staff');
    expect(ticketSource(t({ sourceType: 'widget', createdByType: 'external' }))).toBe('public');
    expect(ticketSource(t({ createdByType: 'external' }))).toBe('public');
    expect(ticketSource(t({ sourceType: 'errors' }))).toBe('automation');
    expect(ticketSource(t({ origin: 'users' }))).toBe('automation');
    expect(ticketSource(t({ createdByType: 'system' }))).toBe('automation');
  });

  it('keys colleagues and widget reporters one by one, automations as one bucket', () => {
    expect(ticketCreatorKey(t({ createdBy: 'u9' }))).toBe('member:u9');
    expect(ticketCreatorKey(t({ createdBy: 'visitor-3', createdByType: 'external', sourceType: 'widget' }))).toBe('app:visitor-3');
    expect(ticketCreatorKey(t({ createdBy: null, createdByType: 'external', sourceType: 'widget' }))).toBe('public');
    // A widget ticket keyed by a member id stays apart from the member's own tickets.
    expect(ticketCreatorKey(t({ createdBy: 'u9', createdByType: 'external' }))).toBe('app:u9');
    expect(ticketCreatorKey(t({ sourceType: 'evolve' }))).toBe('automation');
    expect(ticketCreatorKey(t({ createdBy: null }))).toBe('unknown');
  });
});

describe('matchesTicketFilter', () => {
  it('narrows by creator, agent and channel together', () => {
    const mine = t({ createdBy: 'me', jobId: 'j-work' });
    expect(matchesTicketFilter(mine, EMPTY_TICKET_FILTER, jobOf)).toBe(true);
    expect(matchesTicketFilter(mine, { ...EMPTY_TICKET_FILTER, creator: 'member:me' }, jobOf)).toBe(true);
    expect(matchesTicketFilter(mine, { ...EMPTY_TICKET_FILTER, creator: 'public' }, jobOf)).toBe(false);
    expect(matchesTicketFilter(mine, { ...EMPTY_TICKET_FILTER, agent: 'assigned' }, jobOf)).toBe(true);
    expect(matchesTicketFilter(mine, { ...EMPTY_TICKET_FILTER, agent: 'unassigned' }, jobOf)).toBe(false);
    expect(matchesTicketFilter(mine, { ...EMPTY_TICKET_FILTER, channelId: 'ch2' }, jobOf)).toBe(false);
  });

  it('narrows to one widget reporter, or to the whole widget with "public"', () => {
    const ann = t({ createdBy: 'w1', createdByType: 'external', sourceType: 'widget' });
    const bob = t({ createdBy: 'w2', createdByType: 'external', sourceType: 'widget' });
    expect(matchesTicketFilter(ann, { ...EMPTY_TICKET_FILTER, creator: 'app:w1' }, jobOf)).toBe(true);
    expect(matchesTicketFilter(bob, { ...EMPTY_TICKET_FILTER, creator: 'app:w1' }, jobOf)).toBe(false);
    expect(matchesTicketFilter(ann, { ...EMPTY_TICKET_FILTER, creator: 'public' }, jobOf)).toBe(true);
    expect(matchesTicketFilter(bob, { ...EMPTY_TICKET_FILTER, creator: 'public' }, jobOf)).toBe(true);
  });
});

describe('matchesTicketFilter by category', () => {
  it('keeps only tickets the cloud gave that category; an unclassified ticket never matches one', () => {
    const bug = t({ sourceType: 'widget', category: 'bugfix' });
    const idea = t({ sourceType: 'widget', category: 'feature' });
    const mine = t({ createdBy: 'me' });
    const bugs = { ...EMPTY_TICKET_FILTER, category: 'bugfix' as const };
    expect(isTicketFilterEmpty(bugs)).toBe(false);
    expect(matchesTicketFilter(bug, bugs, jobOf)).toBe(true);
    expect(matchesTicketFilter(idea, bugs, jobOf)).toBe(false);
    expect(matchesTicketFilter(mine, bugs, jobOf)).toBe(false);
    expect(matchesTicketFilter(mine, EMPTY_TICKET_FILTER, jobOf)).toBe(true);
  });
});

describe('groupTickets', () => {
  it('orders stages by the life of a ticket, environments in the project\'s order', () => {
    const rows = [
      t({ id: 'prod', status: 'deployed:prod' }),
      t({ id: 'wait' }),
      t({ id: 'stg', status: 'deployed:staging' }),
      t({ id: 'work', jobId: 'j-work' }),
      t({ id: 'rev', status: 'done', gitBranch: 'b' }),
    ];
    const groups = groupTickets(rows, 'stage', { jobOf, environmentIds: ['staging', 'prod'] });
    expect(groups.map((g) => g.key)).toEqual([
      'stage:waiting', 'stage:working', 'stage:review', 'stage:deployed:staging', 'stage:deployed:prod',
    ]);
  });

  it('puts what needs a person first in the agent grouping, and no agent last', () => {
    const rows = [t({ id: 'a' }), t({ id: 'b', jobId: 'j-work' }), t({ id: 'c', jobId: 'j-help' })];
    expect(groupTickets(rows, 'agent', { jobOf }).map((g) => g.key)).toEqual(['agent:needs_you', 'agent:working', 'agent:none']);
  });

  it('heads the creator grouping with the viewer, then colleagues, then widget reporters by name, then the buckets', () => {
    const rows = [
      t({ id: '1', createdBy: 'zed' }),
      t({ id: '2', createdBy: null, createdByType: 'external', sourceType: 'widget' }),
      t({ id: '6', createdBy: 'w-yoo', createdByType: 'external', sourceType: 'widget' }),
      t({ id: '7', createdBy: 'w-ahn', createdByType: 'external', sourceType: 'widget' }),
      t({ id: '8', createdBy: 'w-yoo', createdByType: 'external', sourceType: 'widget' }),
      t({ id: '3', createdBy: 'amy' }),
      t({ id: '4', createdBy: 'me' }),
      t({ id: '5', sourceType: 'errors' }),
    ];
    const names: Record<string, string> = {
      'member:zed': 'Zed', 'member:amy': 'Amy', 'member:me': 'Me', 'app:w-yoo': 'Yoo', 'app:w-ahn': 'Ahn',
    };
    const groups = groupTickets(rows, 'creator', { jobOf, viewerId: 'me', creatorName: (k) => names[k] ?? k });
    expect(groups.map((g) => g.key)).toEqual([
      'member:me', 'member:amy', 'member:zed', 'app:w-ahn', 'app:w-yoo', 'public', 'automation',
    ]);
    expect(groups.find((g) => g.key === 'app:w-yoo')!.items.map((r) => r.id)).toEqual(['6', '8']);
  });

  it('keeps the list order inside a group and returns no empty groups', () => {
    const rows = [t({ id: 'a' }), t({ id: 'b', jobId: 'j-work' }), t({ id: 'c' })];
    const groups = groupTickets(rows, 'stage', { jobOf });
    expect(groups[0]!.items.map((r) => r.id)).toEqual(['a', 'c']);
    expect(groupTickets([], 'none', { jobOf })).toEqual([]);
  });
});
