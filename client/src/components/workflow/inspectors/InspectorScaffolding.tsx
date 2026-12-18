import { useMemo } from 'react';
import type { WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@runhq/server-protocol';
import {
  computeAvailableVariables,
  findUnresolvedReferences,
  type UnresolvedReference,
  type VariableGroup,
} from './availableVariables';
import { extractReferencesFromTemplate } from './extractReferences';
import { ReferenceWarnings } from './ReferenceWarnings';
import { ConnectedPathsSection, type ConnectedPath } from './ConnectedPathsSection';
import { labelForNode } from './nodeLabel';

/**
 * Bundle of state and renderers shared by every per-type inspector. Each typed
 * inspector renders its config fields then uses `<warnings/>`,
 * `<incomingPaths/>`, `<outgoingPaths/>` slots — typically with incoming
 * pinned just under the title (Trigger has no incoming; Router suppresses
 * the standard outgoing slot in favour of its own per-path UI).
 */
export interface InspectorScaffolding {
  warnings: React.ReactNode;
  incomingPaths: React.ReactNode;
  outgoingPaths: React.ReactNode;
}

interface Args {
  node: WorkflowNode;
  def: WorkflowDefinition;
  templatedStrings: string[];
  /** Suppress the outgoing-paths slot (Router renders its own inline UI). */
  suppressOutgoingPaths?: boolean;
  /** Click handler wired into path rows so the user can navigate the graph. */
  onSelectNode?: (id: string) => void;
  /**
   * Called when the user edits an edge description. The full updated edge
   * array is passed back so callers can replace their state in one shot.
   * Only fires for outgoing paths on nodes with 2+ outgoing edges.
   */
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
}

export function useInspectorScaffolding({
  node, def, templatedStrings,
  suppressOutgoingPaths, onSelectNode, onEdgesChange, readOnly,
}: Args): InspectorScaffolding {
  const groups = useMemo<VariableGroup[]>(
    () => computeAvailableVariables(def, node.id),
    [def, node.id],
  );

  const referencedPaths = useMemo<string[]>(() => {
    const all: string[] = [];
    for (const s of templatedStrings) all.push(...extractReferencesFromTemplate(s));
    return Array.from(new Set(all));
  }, [templatedStrings]);

  const unresolved = useMemo<UnresolvedReference[]>(
    () => findUnresolvedReferences(referencedPaths, groups),
    [referencedPaths, groups],
  );

  const incoming = useMemo<ConnectedPath[]>(
    () => def.edges
      .filter(e => e.target === node.id)
      .map(e => buildPath(def, e.id, e.source)),
    [def, node.id],
  );

  const outgoing = useMemo<ConnectedPath[]>(
    () => def.edges
      .filter(e => e.source === node.id)
      .map(e => buildPath(def, e.id, e.target)),
    [def, node.id],
  );

  const handleDescriptionChange = onEdgesChange
    ? (edgeId: string, description: string) => {
        const next = def.edges.map(e =>
          e.id === edgeId
            ? { ...e, data: { ...(e.data ?? {}), description: description || undefined } }
            : e,
        );
        onEdgesChange(next);
      }
    : undefined;

  const handleConditionChange = onEdgesChange
    ? (edgeId: string, condition: string) => {
        const next = def.edges.map(e =>
          e.id === edgeId
            ? { ...e, data: { ...(e.data ?? {}), condition: condition || undefined } }
            : e,
        );
        onEdgesChange(next);
      }
    : undefined;

  return {
    warnings: <ReferenceWarnings unresolved={unresolved} suggestionFor={(u) => suggestReplacement(u, groups)} />,
    incomingPaths: node.type === 'trigger'
      ? null
      : <ConnectedPathsSection direction="in" paths={incoming} onSelectNode={onSelectNode} readOnly={readOnly} />,
    outgoingPaths: suppressOutgoingPaths
      ? null
      : (
          <ConnectedPathsSection
            direction="out"
            paths={outgoing}
            onSelectNode={onSelectNode}
            onDescriptionChange={handleDescriptionChange}
            onConditionChange={handleConditionChange}
            readOnly={readOnly}
          />
        ),
  };
}

function buildPath(def: WorkflowDefinition, edgeId: string, peerNodeId: string): ConnectedPath {
  const peer = def.nodes.find(n => n.id === peerNodeId);
  const edge = def.edges.find(e => e.id === edgeId);
  return {
    edgeId,
    peerNodeId,
    peerLabel: peer ? labelForNode(peer) : null,
    peerType: peer ? peer.type : null,
    description: edge?.data?.description,
    condition: edge?.data?.condition,
  };
}

/**
 * Cheap nearest-match suggestion for unresolved references. Powers the "Did
 * you mean..?" hint in the warnings banner. We compare `payload`-like typos
 * to declared field names on the resolved root (when the root resolved but
 * the field didn't), and to the set of group prefixes otherwise.
 */
function suggestReplacement(u: UnresolvedReference, groups: VariableGroup[]): string | null {
  if (u.rootResolvedButFieldDidNot) {
    const group = groups.find(g => g.prefix === u.rootSegment);
    if (!group) return null;
    const fieldGuess = nearestByLevenshtein(u.path.split('.')[1] ?? '', group.fields.map(f => f.name));
    if (!fieldGuess) return null;
    return `${u.rootSegment}.${fieldGuess}`;
  }
  const rootGuess = nearestByLevenshtein(u.rootSegment, groups.map(g => g.prefix));
  if (!rootGuess) return null;
  const tail = u.path.includes('.') ? u.path.slice(u.path.indexOf('.')) : '';
  return `${rootGuess}${tail}`;
}

function nearestByLevenshtein(needle: string, haystack: string[]): string | null {
  if (haystack.length === 0 || needle.length === 0) return null;
  let best: { word: string; dist: number } | null = null;
  for (const w of haystack) {
    const d = levenshtein(needle.toLowerCase(), w.toLowerCase());
    if (best === null || d < best.dist) best = { word: w, dist: d };
  }
  // Threshold: only suggest when within ~1/3 of the word length, so we don't
  // suggest "body" for "cron".
  if (!best) return null;
  const threshold = Math.max(2, Math.floor(needle.length / 3));
  return best.dist <= threshold ? best.word : null;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}
