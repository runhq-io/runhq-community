import type { WorkflowNode } from '@runhq/server-protocol';
import { nodeDotClass } from '../nodes/nodeStyles';
import { FIELD_INPUT, FIELD_MONO } from './Field';

export type ConnectedDirection = 'in' | 'out';

export interface ConnectedPath {
  edgeId: string;
  peerNodeId: string;
  /** Display label for the peer node. `null` when the peer no longer exists in def.nodes. */
  peerLabel: string | null;
  /** Peer node type, used to colour the swatch. `null` when stale. */
  peerType: WorkflowNode['type'] | null;
  /**
   * Edge description text. Only meaningful for outgoing edges on sources with
   * 2+ outgoing paths — used by the engine to pick the right branch.
   */
  description?: string;
  /**
   * Deterministic-routing condition (filtrex expression). Optional. Engine
   * evaluates conditions in edge order and takes the first truthy one before
   * falling back to isDefault. Only meaningful for outgoing edges.
   */
  condition?: string;
}

interface Props {
  direction: ConnectedDirection;
  paths: ConnectedPath[];
  onSelectNode?: (id: string) => void;
  /**
   * Called when the user edits an edge description. Only fired for outgoing
   * edges when the source has 2+ outgoing paths.
   */
  onDescriptionChange?: (edgeId: string, description: string) => void;
  /**
   * Called when the user edits an edge condition. Empty string clears the
   * condition (caller should set it to undefined on the edge). Only fired
   * for outgoing edges when the source has 2+ outgoing paths.
   */
  onConditionChange?: (edgeId: string, condition: string) => void;
  readOnly?: boolean;
}

const HEADER: Record<ConnectedDirection, string> = {
  in: 'Incoming paths',
  out: 'Outgoing paths',
};

const EMPTY_COPY: Record<ConnectedDirection, string> = {
  in: 'Nothing feeds into this node yet.',
  out: 'Nothing runs after this node yet.',
};

const ARROW: Record<ConnectedDirection, string> = {
  in: '←',
  out: '→',
};

export function ConnectedPathsSection({ direction, paths, onSelectNode, onDescriptionChange, onConditionChange, readOnly }: Props) {
  // Description inputs only appear on outgoing edges when there are 2+ paths.
  // Single-edge transitions are deterministic — the engine always takes the
  // one available path regardless of description, so the field is noise for
  // one-edge nodes.
  const showDescriptions = direction === 'out' && paths.length >= 2;

  return (
    <div className="border-t border-slate-700/70 pt-4">
      <h4 className="mb-1.5 text-xs font-medium text-slate-300">{HEADER[direction]}</h4>
      {direction === 'out' && paths.length >= 2 && (
        <p className="mb-2 text-xs text-slate-400">The path whose description best fits the result is taken.</p>
      )}
      {paths.length === 0 ? (
        <p className="text-xs text-slate-400">{EMPTY_COPY[direction]}</p>
      ) : (
        <ul className="space-y-2">
          {paths.map(p => {
            const stale = p.peerLabel === null || p.peerType === null;
            return (
              <li key={p.edgeId} className="space-y-1.5">
                <button
                  type="button"
                  disabled={stale}
                  onClick={() => { if (!stale) onSelectNode?.(p.peerNodeId); }}
                  className="flex h-8 w-full items-center gap-2 rounded-lg border border-slate-700 bg-slate-900/60 px-2.5 text-left transition-colors hover:border-slate-500 hover:bg-slate-700/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="text-xs text-slate-500">{ARROW[direction]}</span>
                  <span
                    data-testid="path-swatch"
                    className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(p.peerType)}`}
                  />
                  <span className="truncate text-sm text-slate-200">
                    {p.peerLabel ?? '(deleted node)'}
                  </span>
                </button>
                {showDescriptions && (
                  <>
                    <input
                      type="text"
                      aria-label={`description for edge ${p.edgeId}`}
                      placeholder="when does this path apply?"
                      value={p.description ?? ''}
                      onChange={e => onDescriptionChange?.(p.edgeId, e.target.value)}
                      className={FIELD_INPUT}
                      disabled={readOnly}
                    />
                    <input
                      type="text"
                      aria-label={`condition for edge ${p.edgeId}`}
                      placeholder={'condition (e.g. trigger_priority == "high")'}
                      value={p.condition ?? ''}
                      onChange={e => onConditionChange?.(p.edgeId, e.target.value)}
                      className={FIELD_MONO}
                      disabled={readOnly}
                    />
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
