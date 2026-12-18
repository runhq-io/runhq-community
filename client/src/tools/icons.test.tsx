// @vitest-environment jsdom
/**
 * Every tool needs an icon, and it must be one THIS app can render — the
 * replacement for the deleted `navbar/tabIcons.test.ts`, moved here with the
 * map it guards.
 *
 * `TOOL_ICONS` is a `Record<ToolId, LucideIcon>`, so an omission SHOULD be a
 * type error — but the type only fails where `ToolId` resolves to the same
 * package copy the map was written against, which is not guaranteed in a
 * worktree or a partially built workspace. Adding a tool without an icon
 * therefore shipped `undefined` into the tab list, which React renders as
 * "Element type is invalid" and which took out 70 test files. A runtime
 * assertion costs nothing and does not depend on which copy of the types won.
 *
 * The render sweep guards the other half of the same class of failure. The
 * icon is a REACT COMPONENT, which is why the map lives in the client rather
 * than beside the catalog in `@runhq/ui`: this workspace resolves React 19
 * for that package and React 18 for the app, so an element built by one is
 * refused by the other ("Objects are not valid as a React child"). Type
 * checking cannot see that either. Rendering every entry can.
 *
 * The catalog's own invariants — unique segments, real settings sections,
 * derived defaults, search ranking — are asserted at the catalog, in
 * `packages/ui/src/tools/catalog.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { TOOLS, TOOL_IDS, type ToolId } from '@runhq/ui';
import { TOOL_ICONS } from './icons';

describe('tool icons', () => {
  it('has an icon for every tool in the catalog', () => {
    expect(TOOL_IDS.filter((id) => !TOOL_ICONS[id])).toEqual([]);
  });

  it('has no icon for a tool that no longer exists', () => {
    expect(Object.keys(TOOL_ICONS).filter((id) => !TOOL_IDS.includes(id as ToolId))).toEqual([]);
  });

  it('has metadata for every tool too, so every surface can label it', () => {
    for (const id of TOOL_IDS) {
      expect(TOOLS[id]?.label, `missing label for ${id}`).toBeTruthy();
      expect(TOOLS[id]?.segment, `missing segment for ${id}`).toBeTruthy();
    }
  });

  it('renders every icon in this app\'s own React', () => {
    for (const id of TOOL_IDS) {
      const Icon = TOOL_ICONS[id];
      const { container, unmount } = render(<Icon />);
      expect(container.querySelector('svg'), `${id}'s icon rendered nothing`).not.toBeNull();
      unmount();
    }
  });
});
