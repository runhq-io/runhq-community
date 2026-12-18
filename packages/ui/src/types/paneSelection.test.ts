import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SELECTION, selectionKey, selectionsEqual,
  layoutFromWire, layoutToWire, retiredPlaceFromWire, type ProjectPaneLayout,
} from './paneSelection';
import { DEFAULT_STRIP_TOOLS, TOOLS, TOOL_IDS, isOfferedTool, legacyPinnedTools } from '../tools';

const STRIP = [...DEFAULT_STRIP_TOOLS];

describe('selectionKey', () => {
  it('namespaces tabs so a later selection kind can never collide with a tab id', () => {
    expect(selectionKey({ kind: 'tab', tab: 'jobs' })).toBe('tab:jobs');
  });
});

describe('selectionsEqual', () => {
  it('compares by kind and payload, not identity', () => {
    expect(selectionsEqual({ kind: 'tab', tab: 'todo' }, { kind: 'tab', tab: 'todo' })).toBe(true);
    expect(selectionsEqual({ kind: 'tab', tab: 'todo' }, { kind: 'tab', tab: 'jobs' })).toBe(false);
  });
});

describe('retiredPlaceFromWire', () => {
  it('implies no place for a live tool or no layout', () => {
    expect(retiredPlaceFromWire({ selection: { kind: 'tab', tab: 'jobs' }, openTabs: ['jobs'], activeTab: 'jobs' })).toBeUndefined();
    expect(retiredPlaceFromWire({ openTabs: ['jobs'], activeTab: 'jobs' })).toBeUndefined();
    expect(retiredPlaceFromWire(null)).toBeUndefined();
  });
});

describe('layoutFromWire', () => {
  it('prefers an explicit selection', () => {
    expect(layoutFromWire({ selection: { kind: 'tab', tab: 'todo' }, openTabs: ['jobs'], activeTab: 'jobs' }))
      .toEqual({ selection: { kind: 'tab', tab: 'todo' }, stripTabs: STRIP });
  });

  // Chat rooms used to be pane selections. A layout persisted then must land
  // on the tool the user used last — which those clients always wrote as
  // `activeTab` — not on the default tab and not on a blank pane.
  it('migrates a RETIRED chat selection to the persisted activeTab', () => {
    expect(layoutFromWire({ selection: { kind: 'chat', channelId: 'c1' } as never, openTabs: ['jobs', 'commits'], activeTab: 'commits' }))
      .toEqual({ selection: { kind: 'tab', tab: 'commits' }, stripTabs: STRIP });
  });

  it('migrates a legacy activeTab when no selection is present', () => {
    expect(layoutFromWire({ openTabs: ['jobs', 'todo'], activeTab: 'todo' }))
      .toEqual({ selection: { kind: 'tab', tab: 'todo' }, stripTabs: STRIP });
  });

  it('migrates a RETIRED legacy activeTab through resolveToolId', () => {
    // `pulls` was folded into the unified Git tab, whose stable id is `commits`.
    expect(layoutFromWire({ openTabs: ['pulls'], activeTab: 'pulls' }))
      .toEqual({ selection: { kind: 'tab', tab: 'commits' }, stripTabs: STRIP });
  });

  it('falls back to the default for an unknown activeTab', () => {
    expect(layoutFromWire({ openTabs: [], activeTab: 'nonsense' })).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
  });

  it('falls back to the default for null / empty input', () => {
    expect(layoutFromWire(null)).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
    expect(layoutFromWire({})).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
  });

  // `chat` was briefly a tab (September 2026); layouts saved then still
  // carry it. It is retired with no alias: never a selection, never shown,
  // and the rest of the order is kept as the user put it.
  it('drops the retired `chat` tab wherever a saved layout has it, keeping the order', () => {
    expect(layoutFromWire({ selection: { kind: 'tab', tab: 'chat' as never }, openTabs: ['jobs'], activeTab: 'jobs' }))
      .toEqual({ selection: { kind: 'tab', tab: 'jobs' }, stripTabs: STRIP });
    expect(layoutFromWire({ openTabs: ['chat'], activeTab: 'chat' }).selection).toEqual(DEFAULT_SELECTION);
    expect(layoutFromWire({ stripTabs: ['chat', 'jobs'], stripArranged: true }).stripTabs).toEqual(['jobs']);
  });

  // The strip has its own list and order: a stored strip MARKED as the
  // user's arrangement reads in the order given (retired ids migrated, junk
  // dropped); anything else is the defaults.
  it('reads an arranged strip in the order given, defaulting otherwise', () => {
    expect(layoutFromWire({ stripTabs: ['todo', 'jobs', 'nope', 'pulls'], stripArranged: true }))
      .toMatchObject({ stripTabs: ['todo', 'jobs', 'commits'], stripArranged: true });
    expect(layoutFromWire({ stripTabs: [], stripArranged: true }).stripTabs).toEqual(STRIP);
    expect('stripArranged' in layoutFromWire({ stripTabs: ['nope'], stripArranged: true })).toBe(false);
  });

  // Every client before 2026-10-23 wrote the strip on every save, so an
  // UNMARKED stored strip is a snapshot of that day's defaults (every tool),
  // not a choice — and an old client still open keeps writing one. It reads
  // as today's defaults; only a marked strip is the user's.
  it('reads an unmarked stored strip as the defaults, not as the user\'s arrangement', () => {
    const snapshot = ['overview', 'jobs', 'preview', 'todo', 'commits', 'files', 'users', 'deploy', 'errors', 'evolve', 'analytics', 'settings'];
    const layout = layoutFromWire({ stripTabs: snapshot });
    expect(layout.stripTabs).toEqual(STRIP);
    expect(layout.stripArranged).toBeUndefined();
    expect(layoutFromWire({ stripTabs: snapshot, stripArranged: false as never }).stripTabs).toEqual(STRIP);
  });

  it('rejects a malformed selection rather than trusting it', () => {
    expect(layoutFromWire({ selection: { kind: 'tab', tab: 'nope' } as never })).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
    expect(layoutFromWire({ selection: { kind: 'chat' } as never })).toEqual({ selection: DEFAULT_SELECTION, stripTabs: STRIP });
  });
});

// The left sidebar's per-project rows (the Workbench row + quick-access
// pins) are retired: the sidebar lists projects only. A layout stored with
// `pinnedTabs` is read ONCE for the tools those pins kept on the strip, and
// every save writes the list back empty.
describe('legacy sidebar pins (`pinnedTabs` on the wire)', () => {
  it('pins all within the default strip ⇒ the default strip, NOT arranged', () => {
    for (const pinnedTabs of [['overview', 'jobs', 'preview'], ['jobs'], ['overview'], []]) {
      const layout = layoutFromWire({ pinnedTabs });
      expect(layout.stripTabs).toEqual(STRIP);
      expect('stripArranged' in layout).toBe(false);
    }
  });

  it('a pin outside the strip keeps its tab — appended, and the strip becomes the user\'s arrangement', () => {
    expect(STRIP).not.toContain('commits');
    expect(layoutFromWire({ pinnedTabs: ['overview', 'jobs', 'commits'] }))
      .toEqual({ selection: DEFAULT_SELECTION, stripTabs: [...STRIP, 'commits'], stripArranged: true });
  });

  it('grows an arranged strip that lacks a pinned tool, and leaves one that has it alone', () => {
    expect(layoutFromWire({ stripTabs: ['todo'], stripArranged: true, pinnedTabs: ['commits', 'overview'] }))
      .toMatchObject({ stripTabs: ['todo', 'commits'], stripArranged: true });
    expect(layoutFromWire({ stripTabs: ['todo', 'jobs'], stripArranged: true, pinnedTabs: ['overview', 'jobs'] }))
      .toMatchObject({ stripTabs: ['todo', 'jobs'], stripArranged: true });
  });

  it('reads pins exactly as legacyPinnedTools does: overview, parked, junk and retired ids', () => {
    const parked = TOOL_IDS.find((id) => !isOfferedTool(id) && !TOOLS[id].supersededBy);
    const pinnedTabs = ['overview', 'pulls', 'chat', 'nope', '', 'reports', 'commits', ...(parked ? [parked] : [])];
    // `pulls` → Git (`commits`), deduped against `commits`; `chat` has no
    // successor; `overview` was the fixed Workbench row, never a pin.
    expect(legacyPinnedTools(pinnedTabs)).toEqual(['commits', 'reports']);
    expect(layoutFromWire({ pinnedTabs }).stripTabs).toEqual([...STRIP, 'commits', 'reports']);
    // Nothing usable in the pins adds nothing, and arranges nothing.
    const junk = layoutFromWire({ pinnedTabs: ['overview', 'chat', 'nope', ...(parked ? [parked] : [])] });
    expect(junk.stripTabs).toEqual(STRIP);
    expect('stripArranged' in junk).toBe(false);
  });

  it('never reads pins out of openTabs', () => {
    expect(layoutFromWire({ openTabs: ['deploy'], activeTab: 'deploy' }).stripTabs).toEqual(STRIP);
  });

  it('carries no pins on the layout', () => {
    expect('pinnedTabs' in layoutFromWire({ pinnedTabs: ['overview', 'deploy'] })).toBe(false);
  });

  it('round trip: a legacy Git pin is saved as an arranged strip, and the pins are cleared', () => {
    const wire = layoutToWire(layoutFromWire({ openTabs: ['jobs'], activeTab: 'jobs', pinnedTabs: ['overview', 'jobs', 'commits'] }));
    expect(wire.stripTabs).toEqual([...STRIP, 'commits']);
    expect(wire.stripArranged).toBe(true);
    expect(wire.pinnedTabs).toEqual([]);
    // And the saved row reads back the same strip, now without any pins.
    expect(layoutFromWire(wire)).toEqual({ selection: { kind: 'tab', tab: 'jobs' }, stripTabs: [...STRIP, 'commits'], stripArranged: true });
  });
});

describe('layoutToWire', () => {
  it('mirrors the STRIP into openTabs — NON-EMPTY, since an old server resets to its default on []', () => {
    const wire = layoutToWire({ selection: { kind: 'tab', tab: 'deploy' }, stripTabs: ['jobs', 'deploy'], stripArranged: true });
    expect(wire.stripTabs).toEqual(['jobs', 'deploy']);
    expect(wire.stripArranged).toBe(true);
    expect(wire.openTabs).toEqual(['jobs', 'deploy']);
    expect(wire.activeTab).toBe('deploy');
    expect(wire.selection).toEqual({ kind: 'tab', tab: 'deploy' });
  });

  // The server clamps activeTab to a member of openTabs, and an OLD server
  // migrates the user's tab from activeTab alone — so an active tab with no
  // tab of its own rides along in openTabs rather than activeTab being bent.
  it('keeps activeTab exact by adding an active tab the strip lacks to openTabs', () => {
    const wire = layoutToWire({ selection: { kind: 'tab', tab: 'commits' }, stripTabs: ['overview', 'jobs'], stripArranged: true });
    expect(wire.openTabs).toEqual(['overview', 'jobs', 'commits']);
    expect(wire.activeTab).toBe('commits');
    expect(wire.stripTabs).toEqual(['overview', 'jobs']);
    expect(wire.selection).toEqual({ kind: 'tab', tab: 'commits' });
  });

  // A strip nobody arranged is not written, so the project keeps following
  // the defaults when they change; openTabs (the legacy mirror) still carries
  // it, since an old server insists on a non-empty one.
  it('writes no strip until the user has arranged it', () => {
    const wire = layoutToWire({ selection: { kind: 'tab', tab: 'jobs' }, stripTabs: STRIP });
    expect('stripTabs' in wire).toBe(false);
    expect('stripArranged' in wire).toBe(false);
    expect(wire.openTabs).toEqual(STRIP);
    expect(layoutFromWire(wire).stripTabs).toEqual(STRIP);
  });

  // A list sent is the client's statement; an absent one would be carried
  // over by the server for ever. Empty clears the retired sidebar pins.
  it('always writes pinnedTabs EMPTY, arranged strip or not', () => {
    expect(layoutToWire({ selection: DEFAULT_SELECTION, stripTabs: STRIP }).pinnedTabs).toEqual([]);
    expect(layoutToWire({ selection: { kind: 'library' }, stripTabs: ['jobs'], stripArranged: true }).pinnedTabs).toEqual([]);
  });

  it('round-trips through layoutFromWire', () => {
    const layout: ProjectPaneLayout = {
      selection: { kind: 'tab', tab: 'deploy' },
      stripTabs: ['todo', 'jobs', 'deploy'],
      stripArranged: true,
    };
    expect(layoutFromWire(layoutToWire(layout))).toEqual(layout);
  });
});

// Agent chats once had a group in the pane (`pinnedChats`, `agentChatPinned`).
// They live in the top bar's Help panel now, so a layout stored back then
// reads without those fields and never writes them again.
describe('retired agent-chat pane fields', () => {
  it('drops them on read', () => {
    const layout = layoutFromWire({ openTabs: ['jobs'], activeTab: 'jobs', pinnedChats: ['ch_1'], agentChatPinned: false } as never);
    expect('pinnedChats' in layout).toBe(false);
    expect('agentChatPinned' in layout).toBe(false);
    expect('pinnedChats' in layoutToWire(layout)).toBe(false);
  });
});

// The DASHBOARD CARD order: card ids, in the user's order, carried both ways
// — and never run through the tool vocabulary. An id IS validated, against
// the declared cards.
describe('dashboardCards', () => {
  it('keeps the order given, dropping junk, duplicates and ids that name no card', () => {
    // `pulls` is a retired TOOL id; `pulls:x` is not a card, and must not be
    // rewritten into a `commits:x` that no tool declares either — it simply
    // drops. A card removed from the catalog must not hold a slot for ever.
    expect(layoutFromWire({
      dashboardCards: ['jobs:active', 'todo:open', 'jobs:active', '', 7 as never, 'pulls:x', 'todo:gone'],
    }).dashboardCards).toEqual(['jobs:active', 'todo:open']);
  });

  it('leaves the field ABSENT when the wire has none, so an untouched order is never claimed as a choice', () => {
    expect('dashboardCards' in layoutFromWire({ openTabs: ['jobs'], activeTab: 'jobs' })).toBe(false);
    expect('dashboardCards' in layoutToWire({ selection: DEFAULT_SELECTION, stripTabs: STRIP })).toBe(false);
  });

  it('keeps an EMPTY list on the wire — the statement "back to the catalog order"', () => {
    const wire = layoutToWire({ selection: DEFAULT_SELECTION, stripTabs: STRIP, dashboardCards: [] });
    expect(wire.dashboardCards).toEqual([]);
    expect(layoutFromWire(wire).dashboardCards).toEqual([]);
  });

  it('round-trips with the rest of the layout', () => {
    const layout: ProjectPaneLayout = {
      selection: { kind: 'tab', tab: 'deploy' },
      stripTabs: ['todo', 'jobs', 'deploy'],
      stripArranged: true,
      dashboardCards: ['jobs:active', 'deploy:awaiting', 'todo:open'],
    };
    expect(layoutFromWire(layoutToWire(layout))).toEqual(layout);
  });
});
