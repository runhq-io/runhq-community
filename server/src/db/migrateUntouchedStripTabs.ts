/**
 * Data migration: tell the tool strips a user ARRANGED from the ones that are
 * just a snapshot of the defaults, and let the snapshots go.
 *
 * Until 2026-10-23 every client wrote the project's whole strip (`stripTabs`)
 * on every layout save — a tab click included — so any project a user had
 * ever opened stored the catalog's defaults of that day, and the defaults then
 * covered every tool. Slimming the defaults to Overview · Jobs · Preview ·
 * Todo · Settings would therefore have reached nobody: the stored snapshot
 * wins over the defaults on every read. Clients now write the strip only when
 * the user arranges it, marked `stripArranged: true`, and read only marked
 * strips; this migration settles the rows written before that.
 *
 * A stored strip still in CATALOG ORDER was never dragged: a tab the library adds goes last
 * and a drag reorders, so either leaves a mark on the order. Those strips are
 * dropped and the project follows the defaults. Every other strip was
 * arranged by hand and is marked as the user's, so it stays exactly as it is.
 * A strip that only ever had tabs REMOVED is also in catalog order and goes
 * back to the defaults too — the line drawn here: reset the untouched ones, keep anything dragged into an order of its own.
 *
 * Each stored id is ranked where the catalog puts THAT id. A tool that still
 * has a definition keeps its own place even once it is parked and superseded
 * (Errors, folded into Reports on 2026-11-20, still sits between Deploy and
 * Evolve); ranking it at its successor's place would make every snapshot that
 * held it look dragged. Only a retired id, which has no definition left,
 * stands in its successor's place.
 *
 * Pure (layout JSON in → layout JSON out, null when the row is left alone) so
 * the decision is unit-testable without a database; db/index.ts applies it to
 * every `project_tab_layouts` row exactly once (PRAGMA user_version 11).
 */
import { TOOL_IDS, isToolId, resolveToolId, type ToolId } from '@runhq/server-protocol';

/** The catalog entry a stored id stands for: itself while it is defined, else the tool that replaced it. */
function catalogEntry(raw: unknown): ToolId | undefined {
  return isToolId(raw) ? raw : resolveToolId(raw);
}

/** True when `ids`, each at its catalog entry and deduped, follow the catalog's own order. */
function inCatalogOrder(ids: readonly unknown[]): boolean {
  const seen = new Set<ToolId>();
  let last = -1;
  for (const raw of ids) {
    const id = catalogEntry(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rank = TOOL_IDS.indexOf(id);
    if (rank < last) return false;
    last = rank;
  }
  return true;
}

export function settleStoredStripTabs(layoutJson: string): string | null {
  let layout: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(layoutJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    layout = parsed as Record<string, unknown>;
  } catch {
    return null; // A corrupt row reads as "no layout" already; nothing to settle.
  }
  if (!Array.isArray(layout.stripTabs) || layout.stripArranged === true) return null;
  if (inCatalogOrder(layout.stripTabs)) {
    const { stripTabs: _defaults, stripArranged: _unmarked, ...rest } = layout;
    return JSON.stringify(rest);
  }
  return JSON.stringify({ ...layout, stripArranged: true });
}
