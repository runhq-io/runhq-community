/**
 * Places inside a tool's own strip (`ToolPlaces`, declared by the tool's
 * definition): the parse boundary for every place id that comes from outside
 * — a URL, a saved layout, an assistant's navigate `section`, a hand-off from
 * an older build — and the way any surface names one. Nothing outside the
 * tool's definition spells its place ids.
 */
import { TOOLS, type ToolId } from './catalog.js';
import type { ToolPlaceDestination, ToolPlaces } from './types.js';

/** The tool's places, or undefined for a tool that is one page. */
export function toolPlaces(tool: ToolId): ToolPlaces | undefined {
  return TOOLS[tool]?.places;
}

/** One of the tool's sections (its own page). */
export function isToolSection(tool: ToolId, value: unknown): value is string {
  return typeof value === 'string' && (toolPlaces(tool)?.sections.includes(value) ?? false);
}

/** One of the views inside one of the tool's sections. */
export function isToolView(tool: ToolId, value: unknown): value is string {
  const places = toolPlaces(tool);
  return typeof value === 'string' && !!places && places.sections.some((s) => places.sectionViews[s]?.includes(value));
}

/** A section or a view of the tool. */
export function isToolPlace(tool: ToolId, value: unknown): value is string {
  return isToolSection(tool, value) || isToolView(tool, value);
}

/** Every place of the tool, sections first, in strip order. */
export function toolPlaceIds(tool: ToolId): readonly string[] {
  const places = toolPlaces(tool);
  return places ? [...places.sections, ...places.sections.flatMap((s) => places.sectionViews[s] ?? [])] : [];
}

/** The section a tool opens on when no place is named; undefined for a tool without places. */
export function defaultToolSection(tool: ToolId): string | undefined {
  return toolPlaces(tool)?.sections[0];
}

/**
 * Narrow an untrusted id to where it lands in `tool` today — a place, or the
 * page of settings a retired place moved to — or undefined when it names nothing.
 */
export function resolveToolDestination(tool: ToolId, value: unknown): ToolPlaceDestination | undefined {
  if (isToolPlace(tool, value)) return { kind: 'place', place: value };
  const retired = toolPlaces(tool)?.retired;
  if (typeof value !== 'string' || !retired || !Object.prototype.hasOwnProperty.call(retired, value)) return undefined;
  return retired[value];
}

/** {@link resolveToolDestination}, for a reader that only lands inside the tool itself. */
export function resolveToolPlace(tool: ToolId, value: unknown): string | undefined {
  const destination = resolveToolDestination(tool, value);
  return destination?.kind === 'place' ? destination.place : undefined;
}

/** The strip section a place is in (itself, for a section); undefined for an id that is not a place. */
export function toolPlaceSection(tool: ToolId, place: string): string | undefined {
  const places = toolPlaces(tool);
  if (!places) return undefined;
  if (places.sections.includes(place)) return place;
  return places.sections.find((s) => places.sectionViews[s]?.includes(place));
}

/** The view a place names inside its section; null for a section's own page (or a non-place). */
export function toolPlaceView(tool: ToolId, place: string): string | null {
  return isToolView(tool, place) ? place : null;
}

/** A place as a person reads it: "Inbox", "Accounts › Users". The id itself when the tool has no such place. */
export function toolPlaceLabel(tool: ToolId, place: string): string {
  const places = toolPlaces(tool);
  if (!places) return place;
  if (places.sections.includes(place)) return places.sectionLabels[place] ?? place;
  const section = toolPlaceSection(tool, place);
  return section ? `${places.sectionLabels[section] ?? section} › ${places.viewLabels[place] ?? place}` : place;
}
